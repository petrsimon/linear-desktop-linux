'use strict';

// Tray icon for Linux shells that don't draw the Unity launcher badge.
// Omarchy's Quickshell bar is a StatusNotifierItem host: left-click is
// Activate (Electron's Tray "click"), right-click is the context menu.
//
// The unread count still goes through app.setBadgeCount. This module hears
// the same update via badge.onChange and draws a dot; the number stays in
// the tooltip and the menu.
//
// Closing the last window hides it, so notifications keep arriving. Quit
// (tray menu, Ctrl+Q, File → Quit) calls app.quit(), which emits before-quit
// before any window closes. That sets `quitting`, the window is allowed to
// close, and Linear's will-quit / window-all-closed path still runs.
// LINEAR_NO_TRAY=1 or --no-tray installs none of this.

const { onChange } = require('./badge.js');

const TRAY_PX = 22;
// #eb5757. toBitmap/createFromBitmap are BGRA; alpha 255 so a premultiplied
// pixel is the same four bytes.
const DOT_B = 0x57;
const DOT_G = 0x57;
const DOT_R = 0xeb;
const DOT_A = 0xff;

let cachedIcons;

function trayDisabled({ env = {}, argv = [], hasSwitch = () => false } = {}) {
  return env.LINEAR_NO_TRAY === '1' || argv.includes('--no-tray') || hasSwitch('no-tray');
}

// Diameter is about 35% of the icon. Inset so the disc stays on the bitmap
// and the corner pixel remains the original icon.
function dotGeometry(width) {
  const diameter = Math.max(1, Math.round(width * 0.35));
  const radius = diameter / 2;
  const margin = Math.max(1, Math.round(width * 0.08));
  return { radius, cx: width - margin - radius, cy: margin + radius };
}

function paintUnreadDot(bitmap, width, height) {
  const out = Buffer.from(bitmap);
  const expected = width * height * 4;
  if (out.length !== expected) {
    throw new Error(`paintUnreadDot: ${width}x${height} needs ${expected} bytes, got ${out.length}`);
  }
  const { cx, cy, radius } = dotGeometry(width);
  const r2 = radius * radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy > r2) continue;
      const i = (y * width + x) * 4;
      out[i] = DOT_B;
      out[i + 1] = DOT_G;
      out[i + 2] = DOT_R;
      out[i + 3] = DOT_A;
    }
  }
  return out;
}

// A non-numeric badge ("•") means "something is unread", not a count of 1.
function isMarkerBadge(value) {
  if (value == null || value === '') return false;
  return Number.isNaN(Number.parseInt(String(value), 10));
}

function tooltipText(unread) {
  return unread > 0 ? `Linear — ${unread} unread` : 'Linear';
}

function menuTemplate(unread, { marker = false } = {}) {
  const template = [];
  if (unread > 0) {
    template.push({
      label: marker ? 'Unread notifications' : `${unread} unread`,
      enabled: false,
    });
  }
  template.push(
    { label: 'Open Linear', action: 'open' },
    { type: 'separator' },
    { label: 'Quit Linear', action: 'quit' },
  );
  return template;
}

// Focused and visible hides; hidden or unfocused shows. The host's Activate
// is a single click, so this toggles.
function clickAction({ visible, focused }) {
  return visible && focused ? 'hide' : 'show';
}

// Hiding leaves the window alive, so window-all-closed does not fire. A real
// quit has already set `quitting`, and the window must actually close.
function shouldHideOnClose({ quitting, lastVisible }) {
  return !quitting && lastVisible;
}

function electronMenu(template, actions) {
  return template.map((item) => {
    if (item.action === 'open') return { label: item.label, click: actions.open };
    if (item.action === 'quit') return { label: item.label, click: actions.quit };
    if (item.type === 'separator') return { type: 'separator' };
    return { label: item.label, enabled: false };
  });
}

function loadIcons(nativeImage, iconPath) {
  if (cachedIcons) return cachedIcons;
  const source = nativeImage.createFromPath(iconPath);
  if (source.isEmpty()) throw new Error(`Tray icon not found: ${iconPath}`);
  const { width: sw, height: sh } = source.getSize();
  const long = Math.max(sw, sh) || 1;
  const plain = source.resize({
    width: Math.max(1, Math.round((sw * TRAY_PX) / long)),
    height: Math.max(1, Math.round((sh * TRAY_PX) / long)),
    quality: 'best',
  });
  const { width, height } = plain.getSize();
  // 1x bitmap of the resized icon. BGRA, one byte per channel.
  const bitmap = plain.toBitmap({ scaleFactor: 1 });
  if (bitmap.length !== width * height * 4) {
    throw new Error(`Tray icon bitmap is ${bitmap.length} bytes, expected ${width}x${height} BGRA`);
  }
  const dotted = nativeImage.createFromBitmap(paintUnreadDot(bitmap, width, height), {
    width,
    height,
    scaleFactor: 1,
  });
  cachedIcons = { plain, dotted };
  return cachedIcons;
}

function install(iconPath) {
  if (process.platform !== 'linux') return;
  const { app, BrowserWindow, Menu, Tray, nativeImage } = require('electron');
  if (trayDisabled({ env: process.env, argv: process.argv, hasSwitch: (name) => app.commandLine.hasSwitch(name) })) {
    return;
  }

  const { plain, dotted } = loadIcons(nativeImage, iconPath);
  const tray = new Tray(plain);
  let unread = 0;
  let marker = false;
  let quitting = false;
  let lastFocused = null;

  const remember = (win) => {
    if (win && !win.isDestroyed()) lastFocused = win;
  };

  const preferred = () => {
    const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    const focused = wins.find((w) => w.isFocused());
    if (focused) return focused;
    if (lastFocused && !lastFocused.isDestroyed()) return lastFocused;
    return wins.find((w) => w.isVisible()) ?? wins[0] ?? null;
  };

  const show = (win) => {
    if (!win || win.isDestroyed()) return;
    remember(win);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  const render = () => {
    tray.setImage(unread > 0 ? dotted : plain);
    const text = tooltipText(unread);
    tray.setToolTip(text);
    tray.setTitle(text);
    tray.setContextMenu(
      Menu.buildFromTemplate(
        electronMenu(menuTemplate(unread, { marker }), {
          open: () => show(preferred()),
          quit: () => app.quit(),
        }),
      ),
    );
  };

  tray.on('click', () => {
    const win = preferred();
    if (!win) return;
    if (clickAction({ visible: win.isVisible(), focused: win.isFocused() }) === 'hide') {
      remember(win);
      win.hide();
    } else {
      show(win);
    }
  });

  onChange((count, value) => {
    unread = count;
    marker = isMarkerBadge(value);
    render();
  });

  // will-quit stays Linear's session exit. before-quit is the signal that
  // Quit was requested, and it runs before the windows receive close.
  // Linear's own before-quit handlers are registered at startup, so a quit
  // they cancelled is already visible on the event.
  app.on('before-quit', (event) => {
    if (!event.defaultPrevented) quitting = true;
  });

  const onClose = (win, event) => {
    const visible = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible());
    const lastVisible = visible.length === 1 && visible[0] === win;
    if (!shouldHideOnClose({ quitting, lastVisible })) return;
    // The window stays alive, so window-all-closed does not fire and Linear
    // does not quit. On a real quit `quitting` is already set, this returns
    // above, and that handler still runs.
    event.preventDefault();
    remember(win);
    win.hide();
  };

  const attach = (win) => {
    if (win.isDestroyed()) return;
    // `on`, not `once`: the hidden window is closed for real on quit.
    win.on('close', (event) => onClose(win, event));
  };

  for (const win of BrowserWindow.getAllWindows()) attach(win);
  app.on('browser-window-created', (_event, win) => attach(win));
  app.on('browser-window-focus', (_event, win) => remember(win));

  // Launching Linear again, and a linear:// link, both arrive as
  // second-instance (single-instance lock; not macOS open-url). Show first
  // so Linear's handler, which applies the link, finds the window on screen.
  app.prependListener('second-instance', () => show(preferred()));

  render();
}

module.exports = {
  install,
  paintUnreadDot,
  dotGeometry,
  menuTemplate,
  tooltipText,
  clickAction,
  shouldHideOnClose,
  trayDisabled,
  isMarkerBadge,
};
