#!/bin/sh
# Builds this checkout with the security gate and installs the AppImage.
# The checked-out commit stays the reviewed pin: upstream is fetched only to
# report how far main has moved, and is never merged or pulled.
#
#   scripts/update.sh [--allow-dirty] [--allow-unchecked] [options passed to scripts/build.mjs]
#
#   --allow-dirty       build even if the working tree has uncommitted changes
#   --allow-unchecked   allow --skip-check and --accept-review through to the build
#
# Environment:
#   LINEAR_APPIMAGE_DIR    where Linear.AppImage is installed (default: ~/Applications)

set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root" || exit 1

say() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'
}

have_fuse() { have fusermount3 || have fusermount; }

run_appimage() {
  if have_fuse; then
    "$@"
  else # an AppImage can still run without FUSE by extracting itself first
    APPIMAGE_EXTRACT_AND_RUN=1 "$@"
  fi
}

# Flags may appear anywhere. --allow-dirty and --allow-unchecked stay here;
# everything else is passed to the build.
allow_dirty=0
allow_unchecked=0
accept_review=0
needs_unchecked=0
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    --allow-dirty) allow_dirty=1 ;;
    --allow-unchecked) allow_unchecked=1 ;;
    --accept-review|--accept-review=*) accept_review=1; needs_unchecked=1 ;;
    --skip-check|--skip-check=*) needs_unchecked=1 ;;
  esac
done
if [ "$needs_unchecked" -eq 1 ] && [ "$allow_unchecked" -eq 0 ]; then
  die "--skip-check and --accept-review need --allow-unchecked"
fi

count=$#
seen=0
while [ "$seen" -lt "$count" ]; do
  case "$1" in
    --allow-dirty|--allow-unchecked) shift; count=$((count - 1)) ;;
    *)
      arg=$1
      shift
      set -- "$@" "$arg"
      seen=$((seen + 1))
      ;;
  esac
done

if [ "$allow_dirty" -eq 0 ]; then
  status=$(git status --porcelain) || die "could not read git status"
  [ -z "$status" ] || die "working tree is dirty; commit, stash, or pass --allow-dirty"
fi

say "fetching upstream"
if git fetch upstream; then
  ahead=$(git rev-list --count HEAD..upstream/main) || die "could not compare with upstream/main"
  say "upstream/main is $ahead commit(s) ahead of HEAD (not merged; this checkout stays the reviewed pin)"
else
  say "warning: could not fetch upstream; continuing with this checkout"
fi

if have pnpm; then
  pnpm install --frozen-lockfile
else
  pm=$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)
  [ -n "$pm" ] || die "package.json has no packageManager pnpm version"
  npx -y "pnpm@$pm" install --frozen-lockfile
fi

arch=$(node -p 'process.arch')
wanted=$(tr -d '[:space:]' < packaging/node-pty-version)
bundled="$root/vendor/node-pty-linux-$arch/package.json"
have_pty=""
if [ -f "$bundled" ]; then
  have_pty=$(node -p 'require(process.argv[1]).version' "$bundled")
fi
if [ "$have_pty" != "$wanted" ]; then
  say "building node-pty $wanted"
  scripts/build-node-pty.sh
fi

say "building with the security gate"
# The build's log is on stderr. stdout is the JSON result.
result=$(node scripts/build.mjs --appimage --scan --electron-patch latest "$@") || die "the build failed (see above)"

review_flag=exact
if [ "$accept_review" -eq 1 ]; then
  review_flag=accept
fi
# Paths with a newline would split the two lines below, so Node rejects them.
# The same process checks the report: every check present, none failed or skipped.
parsed=$(printf '%s\n' "$result" | node -e '
const fs = require("fs");
const required = ["authenticode", "clamav", "electron-eol", "vulns", "inventory"];
let s = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let info;
  try { info = JSON.parse(s); }
  catch (error) { console.error("build result is not JSON"); process.exit(1); }
  const appImage = info.appImage;
  const reportPath = info.report;
  if (typeof appImage !== "string" || typeof reportPath !== "string") process.exit(1);
  if (/[\n\r]/.test(appImage) || /[\n\r]/.test(reportPath)) {
    console.error("AppImage or report path contains a newline");
    process.exit(1);
  }
  let report;
  try { report = JSON.parse(fs.readFileSync(reportPath, "utf8")); }
  catch (error) { console.error("could not read the scan report: " + error.message); process.exit(1); }
  if (!Array.isArray(report.checks)) { console.error("scan report has no checks"); process.exit(1); }
  const status = new Map();
  for (const check of report.checks) {
    if (!check || typeof check.id !== "string" || typeof check.status !== "string") {
      console.error("scan report has a malformed check");
      process.exit(1);
    }
    if (status.has(check.id)) { console.error("duplicate check " + check.id); process.exit(1); }
    status.set(check.id, check.status);
  }
  const allowed = new Set(["pass", "warn"]);
  if (process.argv[1] === "accept") allowed.add("review");
  for (const id of required) {
    if (!status.has(id)) { console.error("scan report is missing " + id); process.exit(1); }
    const value = status.get(id);
    if (!allowed.has(value)) { console.error(id + " is " + value); process.exit(1); }
  }
  if (typeof report.appImageSha256 !== "string" || !/^[0-9a-f]{64}$/.test(report.appImageSha256)) {
    console.error("scan report has no AppImage sha256");
    process.exit(1);
  }
  process.stdout.write(appImage + "\n" + reportPath + "\n" + report.appImageSha256 + "\n");
});
' "$review_flag") || die "the build did not produce a usable scan report"
appimage_path=$(printf '%s\n' "$parsed" | sed -n '1p')
report_path=$(printf '%s\n' "$parsed" | sed -n '2p')
appimage_sha=$(printf '%s\n' "$parsed" | sed -n '3p')
if [ -z "$appimage_path" ] || [ ! -f "$appimage_path" ]; then
  die "AppImage not found: $appimage_path"
fi
[ -n "$report_path" ] || die "the build did not report a scan report"
if ! printf '%s\n' "$appimage_sha" | grep -Eq '^[0-9a-f]{64}$'; then
  die "the build did not report an AppImage sha256"
fi

dir=${LINEAR_APPIMAGE_DIR:-$HOME/Applications}
mkdir -p "$dir"
# Copy and check before touching the installed file. A failure here leaves it.
if ! cp "$appimage_path" "$dir/Linear.AppImage.new"; then
  die "could not copy the new AppImage"
fi
actual=$(sha256sum -- "$dir/Linear.AppImage.new") || {
  rm -f "$dir/Linear.AppImage.new"
  die "could not hash the new AppImage"
}
actual=${actual%% *}
if [ "$actual" != "$appimage_sha" ]; then
  rm -f "$dir/Linear.AppImage.new"
  die "AppImage sha256 does not match the report"
fi
if ! chmod +x "$dir/Linear.AppImage.new"; then
  rm -f "$dir/Linear.AppImage.new"
  die "could not mark the new AppImage executable"
fi
if [ -f "$dir/Linear.AppImage" ]; then
  mv "$dir/Linear.AppImage" "$dir/Linear.AppImage.prev" || die "could not move the installed AppImage aside"
fi
if ! mv "$dir/Linear.AppImage.new" "$dir/Linear.AppImage"; then
  if [ -f "$dir/Linear.AppImage.prev" ] && [ ! -e "$dir/Linear.AppImage" ]; then
    mv "$dir/Linear.AppImage.prev" "$dir/Linear.AppImage"
  fi
  die "could not install the new AppImage"
fi
if ! run_appimage "$dir/Linear.AppImage" --integrate; then
  rm -f "$dir/Linear.AppImage"
  if [ -f "$dir/Linear.AppImage.prev" ]; then
    mv "$dir/Linear.AppImage.prev" "$dir/Linear.AppImage"
  fi
  die "could not integrate the new AppImage; the previous one was restored"
fi
say "Linear is at $dir/Linear.AppImage"
say "report: $report_path"
printf '%s\n' "$report_path"
