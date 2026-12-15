import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  paintUnreadDot,
  dotGeometry,
  menuTemplate,
  tooltipText,
  clickAction,
  hidesOnClose,
  showExisting,
  install,
  trayDisabled,
  isMarkerBadge,
} = require('../src/app/tray.js');

const ACCENT = [0x57, 0x57, 0xeb, 0xff]; // #eb5757, BGRA
const ORIGINAL = [1, 2, 3, 4];

function bgra(buf, width, x, y) {
  const i = (y * width + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]];
}

function filled(width, height) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = ORIGINAL[0];
    buf[i + 1] = ORIGINAL[1];
    buf[i + 2] = ORIGINAL[2];
    buf[i + 3] = ORIGINAL[3];
  }
  return buf;
}

test('unread dot is a red circle in the top-right', () => {
  for (const width of [22, 32]) {
    const height = width;
    const src = filled(width, height);
    const out = paintUnreadDot(src, width, height);
    assert.notEqual(out, src);
    assert.deepEqual(bgra(src, width, 0, 0), ORIGINAL);

    const { cx, cy, radius } = dotGeometry(width);
    assert.equal(radius * 2, Math.round(width * 0.35));
    const insideX = Math.floor(cx);
    const insideY = Math.floor(cy);
    assert.ok(insideX > width / 2 && insideY < height / 2, `center ${insideX},${insideY}`);
    assert.deepEqual(bgra(out, width, insideX, insideY), ACCENT);

    // Corner pixels sit outside the disc, including the top-right corner.
    assert.deepEqual(bgra(out, width, width - 1, 0), ORIGINAL);
    assert.deepEqual(bgra(out, width, 0, 0), ORIGINAL);
    assert.deepEqual(bgra(out, width, 0, height - 1), ORIGINAL);
    assert.deepEqual(bgra(out, width, width - 1, height - 1), ORIGINAL);

    let red = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pixel = bgra(out, width, x, y);
        const isRed = pixel[0] === ACCENT[0] && pixel[1] === ACCENT[1] && pixel[2] === ACCENT[2] && pixel[3] === ACCENT[3];
        if (!isRed) {
          assert.deepEqual(pixel, ORIGINAL, `${width}px pixel ${x},${y}`);
          continue;
        }
        red++;
        assert.ok(x > width / 2 && y < height / 2, `${width}px red pixel ${x},${y}`);
      }
    }
    assert.ok(red > 4 && red < (width * height) / 4, `${width}px red count ${red}`);
  }
});

test('tray menu and tooltip follow the unread count', () => {
  assert.equal(tooltipText(0), 'Linear');
  assert.equal(tooltipText(3), 'Linear — 3 unread');
  assert.equal(tooltipText(1), 'Linear — 1 unread');

  assert.deepEqual(
    menuTemplate(0).map((item) => item.label ?? item.type),
    ['Open Linear', 'separator', 'Quit Linear'],
  );

  const items = menuTemplate(3);
  assert.equal(items[0].label, '3 unread');
  assert.equal(items[0].enabled, false);
  assert.deepEqual(
    items.slice(1).map((item) => item.label ?? item.type),
    ['Open Linear', 'separator', 'Quit Linear'],
  );
  assert.equal(items[1].action, 'open');
  assert.equal(items[3].action, 'quit');

  assert.equal(isMarkerBadge('•'), true);
  assert.equal(isMarkerBadge('3'), false);
  const marker = menuTemplate(1, { marker: true });
  assert.equal(marker[0].label, 'Unread notifications');
  assert.equal(marker[0].enabled, false);
  assert.equal(
    menuTemplate(0, { marker: true }).some((item) => item.label === 'Unread notifications'),
    false,
  );
});

test('tray click hides a focused window and shows any other', () => {
  assert.equal(clickAction({ visible: true, focused: true }), 'hide');
  assert.equal(clickAction({ visible: true, focused: false }), 'show');
  assert.equal(clickAction({ visible: false, focused: false }), 'show');
});

test('hidesOnClose is false until the tray is installed', () => {
  assert.equal(process.platform, 'linux');
  assert.equal(hidesOnClose(), false);
  assert.equal(showExisting(), false);

  const previous = process.env.LINEAR_NO_TRAY;
  process.env.LINEAR_NO_TRAY = '1';
  try {
    install('/no/such/icon.png');
    assert.equal(hidesOnClose(), false);
  } finally {
    if (previous === undefined) delete process.env.LINEAR_NO_TRAY;
    else process.env.LINEAR_NO_TRAY = previous;
  }

  const pixels = Buffer.alloc(22 * 22 * 4, 9);
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: 22, height: 22 }),
    resize() {
      return image;
    },
    toBitmap: () => pixels,
  };
  const windows = [];
  install('/icon.png', {
    app: { commandLine: { hasSwitch: () => false }, on() {}, quit() {} },
    BrowserWindow: { getAllWindows: () => windows },
    Menu: { buildFromTemplate: (template) => template },
    Tray: class {
      setImage() {}
      setToolTip() {}
      setTitle() {}
      setContextMenu() {}
      on() {}
    },
    nativeImage: { createFromPath: () => image, createFromBitmap: () => image },
  });
  assert.equal(hidesOnClose(), true);
  assert.equal(showExisting(), false);
  const win = {
    shown: false,
    focused: false,
    isDestroyed: () => false,
    isFocused: () => false,
    isVisible: () => false,
    isMinimized: () => false,
    show() {
      this.shown = true;
    },
    focus() {
      this.focused = true;
    },
    restore() {},
    hide() {},
  };
  windows.push(win);
  assert.equal(showExisting(), true);
  assert.equal(win.shown, true);
  assert.equal(win.focused, true);
});

test('tray opt-out is the env var or the switch', () => {
  assert.equal(trayDisabled({}), false);
  assert.equal(trayDisabled({ env: { LINEAR_NO_TRAY: '1' } }), true);
  assert.equal(trayDisabled({ env: { LINEAR_NO_TRAY: '0' } }), false);
  assert.equal(trayDisabled({ argv: ['linear', '--no-tray'] }), true);
  assert.equal(
    trayDisabled({ hasSwitch: (name) => name === 'no-tray' }),
    true,
  );
});
