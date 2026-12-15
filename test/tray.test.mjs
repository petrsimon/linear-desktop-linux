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
  parseBusctlStatus,
  parseNameHasOwner,
  statusNotifierHost,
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
  let painted = 0;
  install('/icon.png', {
    app: { commandLine: { hasSwitch: () => false }, on() {}, quit() {} },
    BrowserWindow: { getAllWindows: () => windows },
    Menu: { buildFromTemplate: (template) => template },
    Tray: class {
      setImage() {
        painted++;
      }
      setToolTip() {}
      setTitle() {}
      setContextMenu() {}
      on() {}
    },
    nativeImage: { createFromPath: () => image, createFromBitmap: () => image },
  }, { hostProbe: () => true });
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

  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    painted = 0;
    install('/icon.png', electronFor(windows, image, class {
      setImage() {
        painted++;
      }
      setToolTip() {}
      setTitle() {}
      setContextMenu() {}
      on() {}
    }), { hostProbe: () => false });
    assert.equal(hidesOnClose(), false);
    assert.ok(painted > 0, 'the icon is shown even when closing will quit');
    assert.match(warnings.at(-1), /no StatusNotifier host/);

    warnings.length = 0;
    install('/icon.png', electronFor(windows, image, class {
      setImage() {}
      setToolTip() {}
      setTitle() {}
      setContextMenu() {}
      on() {}
    }), { hostProbe: () => null });
    assert.equal(hidesOnClose(), true);
    assert.match(warnings.at(-1), /busctl, gdbus and dbus-send are missing/);
  } finally {
    console.warn = warn;
  }

  const popup = {
    shown: false,
    focused: false,
    isDestroyed: () => false,
    isFocused: () => true,
    isVisible: () => true,
    isMinimized: () => false,
    getParentWindow: () => win,
    show() {
      this.shown = true;
    },
    focus() {
      this.focused = true;
    },
    restore() {},
    hide() {},
  };
  windows.unshift(popup);
  win.shown = false;
  win.focused = false;
  assert.equal(showExisting(), true);
  assert.equal(win.shown, true, 'a parented popup is not the window a relaunch shows');
  assert.equal(popup.shown, false);

  const given = {
    shown: false,
    focused: false,
    isDestroyed: () => false,
    isMinimized: () => false,
    show() {
      this.shown = true;
    },
    focus() {
      this.focused = true;
    },
    restore() {},
  };
  assert.equal(showExisting(given), true);
  assert.equal(given.shown, true);
  assert.equal(given.focused, true);

  popup.shown = false;
  assert.equal(showExisting(popup), true);
  assert.equal(popup.shown, true, 'an explicit live window is shown even if it has a parent');

  given.isDestroyed = () => true;
  win.shown = false;
  assert.equal(showExisting(given), true);
  assert.equal(win.shown, true);

  warnings.length = 0;
  console.warn = (...args) => warnings.push(args.join(' '));
  const badge = require('../src/app/badge.js');
  const onChange = badge.onChange;
  let unsubscribed = 0;
  badge.onChange = (listener) => {
    const undo = onChange(listener);
    return () => {
      unsubscribed++;
      undo();
    };
  };
  try {
    let probes = 0;
    install('/icon.png', electronFor(windows, image, class {
      constructor() {
        throw new Error('tray host rejected the icon');
      }
    }), {
      hostProbe() {
        probes++;
        return true;
      },
    });
    assert.equal(hidesOnClose(), false);
    assert.equal(showExisting(), false);
    assert.equal(probes, 0, 'a failed tray must not enable hide-on-close');
    assert.match(warnings.at(-1), /tray host rejected the icon/);

    warnings.length = 0;
    let destroyed = 0;
    install('/icon.png', electronFor(windows, image, class {
      setImage() {
        throw new Error('render failed');
      }
      setToolTip() {}
      setTitle() {}
      setContextMenu() {}
      on() {}
      destroy() {
        destroyed++;
      }
    }), {
      hostProbe() {
        probes++;
        return true;
      },
    });
    assert.equal(destroyed, 1);
    assert.equal(unsubscribed, 1);
    assert.equal(hidesOnClose(), false);
    assert.equal(probes, 0);
    assert.match(warnings.at(-1), /render failed/);
  } finally {
    badge.onChange = onChange;
    console.warn = warn;
  }
});

function electronFor(windows, image, Tray) {
  return {
    app: { commandLine: { hasSwitch: () => false }, on() {}, quit() {} },
    BrowserWindow: { getAllWindows: () => windows },
    Menu: { buildFromTemplate: (template) => template },
    Tray,
    nativeImage: { createFromPath: () => image, createFromBitmap: () => image },
  };
}

test('StatusNotifier probe parses busctl, gdbus and dbus-send', () => {
  const owned = `PID=3566728
Comm=quickshell
UniqueName=:1.4523
`;
  assert.equal(parseBusctlStatus(owned, '', 0), true);
  assert.equal(parseBusctlStatus('', 'Failed to get credentials: No such device or address\n', 1), false);
  assert.equal(parseBusctlStatus('', 'Failed to connect to bus: No such file or directory\n', 1), null);

  assert.equal(parseNameHasOwner('(true,)'), true);
  assert.equal(parseNameHasOwner('(false,)'), false);
  assert.equal(
    parseNameHasOwner('method return time=1 sender=org.freedesktop.DBus -> destination=:1.2\n   boolean true\n'),
    true,
  );
  assert.equal(
    parseNameHasOwner('method return time=1 sender=org.freedesktop.DBus -> destination=:1.2\n   boolean false\n'),
    false,
  );
  assert.equal(parseNameHasOwner(''), null);

  const calls = [];
  const run = (command) => {
    calls.push(command);
    if (command === 'busctl') return { stdout: owned, stderr: '', status: 0 };
    throw new Error(`should not run ${command}`);
  };
  assert.equal(statusNotifierHost(run), true);
  assert.deepEqual(calls, ['busctl']);

  calls.length = 0;
  assert.equal(
    statusNotifierHost((command) => {
      calls.push(command);
      if (command === 'busctl') return null;
      if (command === 'gdbus') return { stdout: '(false,)\n', stderr: '', status: 0 };
      throw new Error(`should not run ${command}`);
    }),
    false,
  );
  assert.deepEqual(calls, ['busctl', 'gdbus']);

  calls.length = 0;
  assert.equal(
    statusNotifierHost((command) => {
      calls.push(command);
      if (command === 'busctl') return { stdout: '', stderr: 'Failed to connect to bus: No such file or directory\n', status: 1 };
      if (command === 'gdbus') return null;
      if (command === 'dbus-send') {
        return {
          stdout: 'method return time=1 sender=org.freedesktop.DBus -> destination=:1.2\n   boolean true\n',
          stderr: '',
          status: 0,
        };
      }
      return null;
    }),
    true,
  );
  assert.deepEqual(calls, ['busctl', 'gdbus', 'dbus-send']);

  assert.equal(statusNotifierHost(() => null), null);
  assert.equal(
    statusNotifierHost((command) => {
      if (command === 'dbus-send') return { stdout: 'not a reply', stderr: '', status: 0 };
      return { stdout: '', stderr: 'Failed to connect to bus\n', status: 1 };
    }),
    false,
  );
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
