'use strict';

// Entry point of the repackaged app (package.json "main"). Sets up the Linux
// desktop integration that doesn't need to hook into Linear's code, then
// starts Linear's main process. The hooks into Linear's code (terminal
// launcher, unread badge, updater) are build-time patches; see
// scripts/lib/patches.mjs.

const path = require('node:path');
const { app } = require('electron');
const { startUpdateCheck } = require('./update-check.js');
const { wrapAppImageRelaunch } = require('./relaunch.js');

// Linear's restart calls app.relaunch() with no execPath. That would start
// the binary inside the AppImage mount, which is gone once this process exits.
wrapAppImageRelaunch(app);

const ICON_PATH = path.join(__dirname, 'icon.png');

// Client-side window decorations on Wayland compositors that need them
// (GNOME), and the XDG GlobalShortcuts portal for the global command menu.
// Merged into any --enable-features the user passed.
const features = new Set(app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean));
features.add('WaylandWindowDecorations').add('GlobalShortcutsPortal');
app.commandLine.appendSwitch('enable-features', [...features].join(','));

// "Open Linear Links in This App" in the File menu, with its current state,
// and a notice when the browser takes web links back.
const links = require('./links.js');
links.refresh();
links.watchForTakeover();
require('./menu.js').install();

// A local record of the notifications Linear pushes, for "why didn't I get it".
require('./notification-log.js').install();

// Wayland takes the icon from the desktop entry; X11 needs it on the window.
app.on('browser-window-created', (_event, win) => win.setIcon(ICON_PATH));
app.whenReady().then(() => {
  startUpdateCheck(ICON_PATH);
  // Unread dot for shells that don't draw the Unity badge. Hiding on close
  // is Linear's own handler, which asks hidesOnClose(). Linux only;
  // --no-tray opts out.
  if (process.platform === 'linux') require('./tray.js').install(ICON_PATH);
});

require('../out/main/index.js');
