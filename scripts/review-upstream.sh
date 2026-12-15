#!/bin/sh
# Shows what upstream/main has that this checkout does not, and writes the
# full diff for review. Does not merge.
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root" || exit 1

say() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ $# -eq 0 ] || die "this script takes no arguments"

say "fetching upstream"
git fetch upstream
printf 'commits on upstream/main not in HEAD:\n'
git log --oneline HEAD..upstream/main
printf '\n'
git diff --stat HEAD...upstream/main

mkdir -p "$root/.cache"
sha=$(git rev-parse --short upstream/main)
diff_path="$root/.cache/upstream-$sha.diff"
git diff HEAD...upstream/main > "$diff_path"
printf '%s\n' "$diff_path"
