'use strict';

// Electron's app.relaunch() starts process.execPath when execPath is omitted.
// Inside an AppImage that path is under /tmp/.mount_*, and the runtime
// unmounts it as this process exits, so the new instance dies. APPIMAGE is
// the path the user actually launched.

function relaunchOptions(options = {}, { appImage, argv }) {
  return {
    execPath: options.execPath || appImage,
    args: options.args || argv.slice(1),
  };
}

function wrapAppImageRelaunch(app, env = process.env, argv = process.argv) {
  if (!env.APPIMAGE) return;
  const relaunch = app.relaunch.bind(app);
  app.relaunch = (options) => relaunch(relaunchOptions(options, { appImage: env.APPIMAGE, argv }));
}

module.exports = { relaunchOptions, wrapAppImageRelaunch };
