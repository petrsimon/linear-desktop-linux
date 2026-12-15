#!/bin/sh
# Builds this checkout with the security gate and installs the AppImage.
# The checked-out commit stays the reviewed pin: upstream is fetched only to
# report how far main has moved, and is never merged or pulled.
#
#   scripts/update.sh [--allow-dirty] [options passed to scripts/build.mjs]
#
#   --allow-dirty    build even if the working tree has uncommitted changes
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

# --allow-dirty may appear anywhere. Everything else is passed to the build.
allow_dirty=0
count=$#
seen=0
while [ "$seen" -lt "$count" ]; do
  case "$1" in
    --allow-dirty) allow_dirty=1; shift; count=$((count - 1)) ;;
    -h|--help) usage; exit 0 ;;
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
git fetch upstream
ahead=$(git rev-list --count HEAD..upstream/main) || die "could not compare with upstream/main"
say "upstream/main is $ahead commit(s) ahead of HEAD (not merged; this checkout stays the reviewed pin)"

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

parsed=$(printf '%s\n' "$result" | node -e '
let s = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  const info = JSON.parse(s);
  if (typeof info.appImage !== "string" || typeof info.report !== "string") process.exit(1);
  process.stdout.write(info.appImage + "\n" + info.report + "\n");
});
') || die "the build did not report an AppImage and a scan report"
appimage_path=$(printf '%s\n' "$parsed" | sed -n '1p')
report_path=$(printf '%s\n' "$parsed" | sed -n '2p')
if [ -z "$appimage_path" ] || [ ! -f "$appimage_path" ]; then
  die "AppImage not found: $appimage_path"
fi
[ -n "$report_path" ] || die "the build did not report a scan report"

dir=${LINEAR_APPIMAGE_DIR:-$HOME/Applications}
mkdir -p "$dir"
# Rename the installed app aside first. If the copy fails, put it back.
if [ -f "$dir/Linear.AppImage" ]; then
  mv "$dir/Linear.AppImage" "$dir/Linear.AppImage.prev"
fi
if ! cp "$appimage_path" "$dir/Linear.AppImage.new"; then
  if [ -f "$dir/Linear.AppImage.prev" ] && [ ! -e "$dir/Linear.AppImage" ]; then
    mv "$dir/Linear.AppImage.prev" "$dir/Linear.AppImage"
  fi
  die "could not copy the new AppImage"
fi
chmod +x "$dir/Linear.AppImage.new"
mv "$dir/Linear.AppImage.new" "$dir/Linear.AppImage"
run_appimage "$dir/Linear.AppImage" --integrate
say "Linear is at $dir/Linear.AppImage"
say "report: $report_path"
printf '%s\n' "$report_path"
