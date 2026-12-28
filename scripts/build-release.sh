#!/bin/sh
# Builds the download assets for the current commit into <out> (default dist/release):
#   steak-dsh.tar.gz   the package's shipped files (package.json "files" plus package.json itself)
#   install.sh    the one-step installer
#   SHA256SUMS    checksums of the two files above
# The archive carries the native program for macOS and Linux (arm64, x86_64); building needs Clack and either Linack or Docker.
# Usage: scripts/build-release.sh [out-dir]   (run from a clean checkout of the release tag)
set -eu
cd "$(dirname "$0")/.."
OUT="${1-dist/release}"
ROOT=$(pwd -P)
# Refuse an output folder that would make `rm -rf` destroy more than a build: empty, `.`, `/`, the repository
# root, or any folder that contains it.
case "$OUT" in ""|.|./|/|..|../) echo "build-release: refusing to use '$OUT' as the output folder" >&2; exit 1 ;; esac
if [ -d "$OUT" ]; then
  out_abs=$(cd "$OUT" && pwd -P)
  case "$ROOT/" in "$out_abs"/*) echo "build-release: refusing to use '$OUT' (the repository root or a folder above it) as the output folder" >&2; exit 1 ;; esac
  [ "$out_abs" != "/" ] || { echo "build-release: refusing to use '/' as the output folder" >&2; exit 1; }
fi
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "build-release: the working tree has changes; build from a clean checkout" >&2; exit 1; }
commit=$(git rev-parse HEAD)
rm -rf "$OUT"; mkdir -p "$OUT"
stage=$(mktemp -d "${TMPDIR:-/tmp}/steak-dsh-build.XXXXXX"); trap 'rm -rf "$stage"' EXIT
# Exactly what npm would ship: the "files" list in package.json, plus package.json itself. The list is read from
# package.json so a newly shipped file (0.2.0 added long.patch.yml) can never be left out of the archive.
sed -n '/"files": \[/,/\]/p' package.json | sed -n 's/^ *"\([^"]*\)",\{0,1\}$/\1/p' > "$stage.files"
[ -s "$stage.files" ] || { echo "build-release: package.json has no files list" >&2; exit 1; }
set -- package.json
while IFS= read -r entry; do set -- "$@" "$entry"; done < "$stage.files"
rm -f "$stage.files"
git archive --format=tar HEAD -- "$@" | tar -x -C "$stage" || { echo "build-release: a path in the package.json files list is not committed" >&2; exit 1; }
for entry in "$@"; do
  [ -e "$stage/$entry" ] || { echo "build-release: $entry is in the package.json files list but missing from HEAD" >&2; exit 1; }
done
# The native programs.
CLACK="${CLACK_BIN:-$(command -v clack)}"
export MACOSX_DEPLOYMENT_TARGET=14.0 CLACK_CACHE_DIR="${CLACK_CACHE_DIR:-/tmp/clack-cache-steak-dsh}"
SIGN_ID=""
if [ "$(uname -s)" = Darwin ] && [ "${ALLOW_UNSIGNED:-}" != 1 ]; then
  SIGN_ID="${CODESIGN_IDENTITY:-$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)}"
  [ -n "$SIGN_ID" ] || { echo "build-release: no Developer ID Application identity in the keychain; set CODESIGN_IDENTITY" >&2; exit 1; }
fi
for pair in arm64:aarch64-apple-darwin x86_64:x86_64-apple-darwin; do
  dir="$stage/bin/native/darwin-${pair%%:*}"; mkdir -p "$dir"
  "$CLACK" build --release --strict --strip --target "${pair#*:}" -o "$dir/steak-dsh" .
  if [ -n "$SIGN_ID" ]; then
    codesign --force --options runtime --timestamp --identifier steak-dsh --sign "$SIGN_ID" "$dir/steak-dsh"
    codesign --verify --strict "$dir/steak-dsh"
  fi
  if strings -a "$dir/steak-dsh" | grep -qF "$HOME"; then echo "build-release: $dir/steak-dsh contains $HOME" >&2; exit 1; fi
done
sh scripts/build-linux.sh "$stage.linux"
for arch in arm64 x86_64; do
  mkdir -p "$stage/bin/native/linux-$arch"; cp "$stage.linux/$arch/steak-dsh" "$stage/bin/native/linux-$arch/"
done
rm -rf "$stage.linux"
# Deterministic: sorted names, fixed owner and times.
( cd "$stage" && find . -mindepth 1 | LC_ALL=C sort | sed 's|^\./||' > "$stage.list" )
if tar --version 2>/dev/null | grep -qi gnu; then
  tar -C "$stage" --owner=0 --group=0 --numeric-owner --mtime=@0 --no-recursion -czf "$OUT/steak-dsh.tar.gz" -T "$stage.list"
else
  # bsdtar cannot leave the time out of the gzip header itself, so compress with `gzip -n`.
  # A temp tar first, so a tar failure is not hidden by a pipe.
  COPYFILE_DISABLE=1 tar -C "$stage" --uid 0 --gid 0 --uname root --gname root --no-xattrs --no-recursion -cf "$stage.tar" -T "$stage.list" \
    || { echo "build-release: tar failed" >&2; exit 1; }
  gzip -n < "$stage.tar" > "$OUT/steak-dsh.tar.gz" || { echo "build-release: gzip failed" >&2; exit 1; }
  rm -f "$stage.tar"
fi
rm -f "$stage.list"
cp scripts/install.sh "$OUT/"
( cd "$OUT" && if command -v sha256sum >/dev/null 2>&1; then sha256sum steak-dsh.tar.gz install.sh; else shasum -a 256 steak-dsh.tar.gz install.sh; fi > SHA256SUMS )
echo "built $OUT for $commit"; ls -l "$OUT"
