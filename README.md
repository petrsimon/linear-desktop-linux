# Linear desktop for Linux (unofficial)

Runs the **official** Linear desktop app on Linux. Linear ships the same
Electron app for macOS and Windows but no Linux build. This project builds one
on your machine from Linear's Windows release, and adds the few Linux pieces
Linear's code lacks.

Because it runs Linear's own desktop code, you get the real app: native
notifications that open the issue when clicked, tabs, the global command menu,
`linear://` links, the unread badge, starting coding agents (amp, claude,
codex, opencode) in a terminal, and Linear's local coding sessions with their
built-in terminal. Web wrappers around linear.app miss these,
notifications included.

Not affiliated with or endorsed by Linear. See [Licensing](#licensing).

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/adi961/linear-desktop-linux/main/get.sh | sh
```

This downloads Linear from Linear (verified against its published hash),
builds the Linux app and installs it for your user. Linear then appears in your
app launcher. You need `curl` and `tar`; the build brings its own Node.js if
yours is older than 20.12 or missing. The first run downloads about 360 MB.

Options (pass them after `sh -s --`, e.g. `… | sh -s -- --system`):

| Option | |
|---|---|
| `--appimage` | Build `~/Applications/Linear.AppImage` instead of installing, and add it to the app menu |
| `--no-integrate` | With `--appimage`: don't add it to the app menu |
| `--system` | Install for all users into `/opt` (asks for sudo) |
| `--open-links` | Open Linear links from other apps in Linear (see [Linear links](#linear-links)) |
| `--uninstall` | Remove Linear and the build cache (add `--system` for a system-wide install). Your Linear data in `~/.config/Linear` is kept |

To read the script before running it: `curl -fsSLO https://raw.githubusercontent.com/adi961/linear-desktop-linux/main/get.sh`,
then `sh get.sh`.

### AppImage

`… | sh -s -- --appimage` produces a single-file `Linear.AppImage` (x86_64 or
aarch64). It also needs the `file` command. The AppImage manages its own
desktop integration:

```sh
~/Applications/Linear.AppImage --integrate     # add to the app menu, register linear:// links
~/Applications/Linear.AppImage --unintegrate   # undo that
```

Notifications, the unread badge and `linear://` links need the menu entry that
`--integrate` adds. Without FUSE installed the AppImage still runs, but unpacks
itself on every start; install `fuse3` to avoid that. On exit it waits until
nothing it started from inside the mount is still running, including
Chromium's crash reporter, and only then unmounts. Restart launches this
AppImage again; Linear would otherwise start the binary inside the mount.

## Linear links

Linear can open `linear.app` links you click in Slack, email or a terminal in
the app instead of the browser. Turn it on in Linear's **File** menu
(press Alt to show the menu bar): **Open Linear Links in This App**. Or install
with `--open-links`.

It registers a small link handler (`linear-links`) for web links: links to
Linear pages (issues, projects, views, inbox, reviews…) go to the app, and
everything else goes on to your browser, unchanged. Turning it off, or
uninstalling, hands web links back to that browser. To see where a link would
open: `~/.local/share/linear-desktop/linear-links --explain <url>`.

Chrome, Chromium, Brave and Edge then show "not your default browser", and
accepting that hands web links back to them. When you turn link handling on,
Linear offers to stop the browser asking (a browser policy,
`DefaultBrowserSettingEnabled: false`; needs your password once). If links get
taken back anyway, Linear tells you, and clicking the notification switches
them back.

Why not Linear's own "open in desktop app" setting? linear.app only hands links
to the desktop app when the browser reports macOS or Windows, and the setting
is stored in each browser rather than your account, so on Linux it can't take
effect. This handler uses the same rules as linear.app, including leaving
links the app itself sends to the browser where they are.

## Notifications

Linear's notifications appear as desktop notifications while the app runs,
except while a Linear window is focused (as on macOS and Windows). Closing the
window hides it to the tray, so Linear keeps running and notifications keep
arriving. Quit from the tray menu (**Quit Linear**); Ctrl+Q and File → Quit
do the same. While something is unread the tray icon shows a red dot, and the
tooltip and menu show the count ("3 unread", or "Unread notifications" when
Linear sends a dot rather than a number).

Set `LINEAR_NO_TRAY=1`, or start Linear with `--no-tray`, to skip the tray
and quit when the last window closes.

Check Linear's settings (Notifications) for which kinds go to the desktop; that's
separate from mobile.

Missing one? `~/.config/Linear/logs/linux-notifications.log` lists every
notification Linear sent to the app and whether it was shown.

## Sandbox

Linear runs with Chromium's sandbox, and refuses to start with it turned off.
The sandbox needs unprivileged user namespaces, or a setuid helper.

- **Regular install:** works everywhere. If user namespaces are restricted,
  `--system` installs the setuid helper, and the installer tells you when you
  need it.
- **AppImage:** can't use the setuid helper. On Ubuntu 24.04 and later,
  AppArmor restricts user namespaces, and the AppImage explains this instead of
  starting. Allow it once with
  `~/Applications/Linear.AppImage --install-apparmor-profile` (uses sudo). This
  installs the same kind of profile Ubuntu ships for Chrome, Brave and Slack;
  see it with `--print-apparmor-profile`. Where user namespaces are switched
  off in the kernel, use the regular install.

## Updating

Linear tells you when a new version is out. Run the install command again to
update; downloads that haven't changed are reused.

## Build from a checkout

Needs Node.js 20.12+ and pnpm.

```sh
pnpm install
scripts/build-node-pty.sh     # optional: Linear's local terminal (needs a C++ toolchain)
pnpm build                    # or: pnpm build --appimage, --arch arm64, --help
./dist/linear-<version>-linux-x64/install.sh             # per user
sudo ./dist/linear-<version>-linux-x64/install.sh --system
```

## Security gate

`node scripts/build.mjs --scan` checks a Linear update before the new files
replace `dist`. It is off unless you pass it, so the same build can be used
without the extra tools. A failed check stops while the result is still in a
staging directory; the previous output stays in place.

| Check | What a pass shows | What it does not show |
|---|---|---|
| `authenticode` | The Windows installer's primary signature is Linear Orbit, Inc. (organization, serial number 7241468, jurisdiction US), that signature's own verification is ok, and its timestamp verifies | That the signing key was not stolen, or that the files inside are harmless. A new certificate serial (a renewal) is a warning |
| `clamav` | ClamAV scanned the installer, the unpacked app, and the staged build (including the AppImage) and matched no signature. Expect about 10 minutes | Malware the database has never seen. Each target is scanned on its own. A missing summary, zero files, a contradictory summary, or `Heuristics.Limits.Exceeded` fails the check. If `freshclam` fails and the database is under 48 hours old, the check warns and still scans |
| `electron-eol` | Linear's Electron `x.y.z` major is still supported, and the endoflife.date document is for that major | Individual Chromium vulnerabilities. A version that is not `x.y.z`, a document for another major, or an unreachable endoflife.date fails the build |
| `vulns` | trivy scanned `pnpm-lock.yaml`, listed its packages, and reported no high or critical advisories. OSV has nothing high, critical, already fixed, or of unknown severity for the Electron in use and, when bundled, node-pty | A lower-severity advisory with no fix, which is a warning. trivy is not pointed at the built app |
| `inventory` | Native binaries, npm dependencies and the hosts in `out/main` and `out/preload` (`.js`, `.mjs`, `.cjs`, including `ws` and `wss`) match the last accepted build | That a new host is safe. A new native binary, a new or changed dependency, or a new host stops the build until `--accept-review`. Removals are only noted. The first scanned build records a baseline |

A scanner that is not installed fails the check and names what to install.
`--skip-check <id>` (repeatable) is the way to skip one, and the report says so.

Needs `osslsigncode`, ClamAV (`freshclam` and `clamscan`) and `trivy` on `PATH`.

| Option | |
|---|---|
| `--scan` | Run the gate |
| `--skip-check <id>` | Skip one check. The report records it |
| `--accept-review` | Continue when inventory finds something new |
| `--electron-patch exact\|latest` | Keep Linear's Electron, or build with the latest release of that major (default `exact`). Still verified against Electron's published SHA-256. `latest` requires `--scan` |
| `--ca-bundle <file>` | CA bundle for the signature. Otherwise `/etc/ssl/certs/ca-certificates.crt`, then `/etc/pki/tls/certs/ca-bundle.crt`, then `/etc/ssl/cert.pem` |
| `--clamav-db <dir>` | ClamAV databases (default `$XDG_CACHE_HOME/linear-desktop-linux/clamav`, or `~/.cache/linear-desktop-linux/clamav`) |
| `--state-dir <dir>` | Where the inventory baseline is kept (default `$XDG_STATE_HOME/linear-desktop-linux`, or `~/.local/state/linear-desktop-linux`). Not the download cache |

The report is `<cache>/reports/linear-<version>-<arch>-<time>.json`.
`BUILD-INFO.json` lists one status per check and, when an AppImage or tarball
was built, its sha256. The baseline is
`<state-dir>/baselines/linear-<arch>.json`, and it is written only after the
build has succeeded with no skipped check. A missing baseline is a warning
that names that path. A file that is present but not a baseline fails the
build. It includes the Authenticode certificate serial.

`scripts/update.sh` updates an AppImage installed from this checkout. It
refuses a dirty tree unless `--allow-dirty` is set, fetches `upstream` and
prints how many commits `upstream/main` is ahead (a failed fetch is a warning,
and the build continues), installs dependencies from the lockfile, rebuilds
`node-pty` when the vendored copy's version differs, then builds with
`--appimage --scan --electron-patch latest`. It never merges `upstream`: the
checked-out commit stays the pin you reviewed. `--skip-check` and
`--accept-review` are refused unless `--allow-unchecked` is also set. The
report must contain exactly one result for each check, and each status must
be `pass`, `warn`, or `review` (review only with `--accept-review`). It copies
the new AppImage to `Linear.AppImage.new`, checks that copy's sha256 against
the report, and only then moves the installed `Linear.AppImage` aside to
`Linear.AppImage.prev`. A failure before that move leaves the installed file
alone. The directory is `LINEAR_APPIMAGE_DIR` (default `~/Applications`). If
`--integrate` fails, the previous AppImage is put back. Further arguments are
passed through to the build. The last line it prints is the report path.

`scripts/review-upstream.sh` fetches `upstream` and prints the commits and
the diff stat you have not taken. The full diff is written to
`.cache/upstream-<sha>.diff`, and the script prints that path. Read it, then
move this checkout forward yourself when you want that pin.

## How it works

| Piece | Where |
|---|---|
| Installer: fetches the builder release and Node.js if needed, builds, installs | `get.sh` |
| Build: download and verify, extract (7-Zip compiled to WebAssembly), patch, repack, set Electron fuses | `scripts/build.mjs`, `scripts/lib/` |
| Optional security gate (`--scan`) and the AppImage update from this checkout | `scripts/lib/gate/`, `scripts/update.sh` |
| Patches to Linear's minified main process: literal before/after pairs, each must match exactly once or the build fails | `scripts/lib/patches.mjs` |
| Linux modules packed into the app at `/linux` | `src/app/` |
| Install script, desktop entry, AppImage launcher, link handler | `packaging/` |
| `node-pty` for Linear's local terminal, compiled for Linux | `scripts/build-node-pty.sh` → `vendor/` |

What the patches change on Linux (macOS and Windows code is untouched):

- **Coding-agent terminal launcher**: Linear's macOS launcher, with its `open -a`
  replaced by a Linux terminal (`src/app/terminal.js`). Linear's choice of
  terminal is used first, then `$TERMINAL`, `xdg-terminal-exec`, and known
  emulators.
- **Unread badge**: the Unity LauncherEntry API, which KDE Plasma, Dash-to-Dock
  and Ubuntu Dock show, and a dot on the tray icon where that signal isn't
  drawn (`src/app/badge.js`, `src/app/tray.js`).
- **Window lifecycle**: closing the last window hides it when a StatusNotifier
  host is running (`org.kde.StatusNotifierWatcher`), using Linear's macOS close
  behaviour, and launching Linear again focuses that window. The tray icon is
  still shown without a host, but closing then quits, because nothing could
  bring the window back. If `busctl`, `gdbus` and `dbus-send` are all missing,
  closing still hides. Quit in the tray menu exits; the next launch restores
  the window. `LINEAR_NO_TRAY=1` or `--no-tray` quits when the window closes
  (`src/app/tray.js`). The AppImage stays mounted until
  `chrome_crashpad_handler` has exited, so that helper is not left running
  from a filesystem that has gone away.
- **Updater**: off, replaced by the update notification
  (`src/app/update-check.js`).

`src/app/bootstrap.js` also turns on Wayland window decorations and the
GlobalShortcuts portal, sets the window icon, adds the tray icon
(`src/app/tray.js`), and adds **File → Open Linear Links in This App** to
Linear's menu (`src/app/menu.js`, `src/app/links.js`).

Linear's local terminal needs `node-pty`, which Linear's Windows build doesn't
include. The release ships it compiled for Linux x64 and arm64
(`scripts/build-node-pty.sh`; MIT licensed). A build without it hides the
terminal rather than offering one that can't start.

Not ported: macOS-only features (trackpad haptics, force press, swipe
navigation, app activation, the `screencapture` screenshot tool, opening
folders in other apps).

## Licensing

This project's code is MIT licensed. Linear's app is Linear's software. Its
[terms](https://linear.app/terms) don't allow redistributing it, so this
project never publishes a built app: releases contain only the build tooling,
and every user's machine downloads Linear directly from Linear. Whether
building it this way is in line with Linear's terms is for you to judge.

## Development

```sh
pnpm test                                               # unit tests
LINEAR_MAIN_JS=path/to/out/main/index.js pnpm test      # also patch Linear's real bundle
pnpm package-builder && test/e2e/get-sh.sh ubuntu:24.04 [--appimage | --open-links]   # installer in a clean container
```

A weekly CI job builds against Linear's latest release and opens an issue if a
patch stops matching.
