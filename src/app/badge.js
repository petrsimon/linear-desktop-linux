'use strict';

// Unread badge on Linux. Called from Linear's badge function (see the
// badge-linux patch) with the badge string Linear sends: an unread count, or a
// non-numeric marker such as a dot.

const listeners = new Set();
let announced = false;
let announcedCount = 0;
let announcedValue;

function badgeCount(value) {
  if (!value) return 0;
  const n = Number.parseInt(value, 10);
  return Number.isNaN(n) ? 1 : Math.max(0, n);
}

// The tray listens here. This file does not import the tray: the launcher
// badge and the icon are independent, and a tray failure must not break the
// call Linear makes into setBadge.
function onChange(listener) {
  listeners.add(listener);
  const unsubscribe = () => listeners.delete(listener);
  // Installed at whenReady, which can be after the first badge. If that
  // replay throws, drop the listener so a broken tray does not stay attached.
  try {
    if (announced) listener(announcedCount, announcedValue);
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return unsubscribe;
}

// Electron sends the com.canonical.Unity.LauncherEntry signal for
// application://<desktopName>; KDE Plasma, Dash-to-Dock and Ubuntu Dock show it.
function setBadge(value) {
  const count = badgeCount(value);
  require('electron').app.setBadgeCount(count);
  announced = true;
  announcedCount = count;
  announcedValue = value;
  for (const listener of listeners) {
    try {
      listener(count, value);
    } catch (error) {
      console.warn('linux badge listener:', error);
    }
  }
}

module.exports = { badgeCount, setBadge, onChange };
