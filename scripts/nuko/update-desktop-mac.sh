#!/bin/bash
set -euo pipefail

repo=$(cd "${1:?Supply the path to the Nuko checkout}" && pwd)
config=${2:?Supply the path to the publisher configuration}
source "$config"
: "${NUKO_DESKTOP_SIGN_IDENTITY:?Set the signing identity in the publisher configuration}"
: "${NUKO_DESKTOP_UPDATE_URL:?Set the tailnet update URL in the publisher configuration}"
: "${NUKO_DESKTOP_UPDATE_DIRECTORY:?Set the local feed directory in the publisher configuration}"
export NUKO_DESKTOP_SIGN_IDENTITY NUKO_DESKTOP_UPDATE_URL
export PATH="$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
node_version=26.13.1
arch=$(uname -m)
[[ $arch != x86_64 ]] || arch=x64
feed=${NUKO_DESKTOP_UPDATE_URL%/}
publish_dir="$NUKO_DESKTOP_UPDATE_DIRECTORY/$arch"
[[ $feed == */"$arch" && $publish_dir == /* ]] || exit 2

state="$HOME/Library/Application Support/Nuko Desktop Publisher"
umask 077
mkdir -p "$state/runs"
# Runs every 30 minutes, so diagnostics are kept for two weeks.
find "$state/runs" -type f -mtime +14 -delete 2>/dev/null || true
exec 9>>"$state/publisher.lock"
if ! /usr/bin/perl -e 'use Fcntl qw(:flock); flock(STDIN, LOCK_EX | LOCK_NB) or exit 1' <&9; then
  echo 'The desktop publisher is locked.' >&2
  exit 1
fi
run_log=$(mktemp "$state/runs/publish.XXXXXX")
signing_hash=$(security find-identity -v -p codesigning |
  awk -F '"' '$2 == ENVIRON["NUKO_DESKTOP_SIGN_IDENTITY"] { split($1, fields); print fields[2] }')
export signing_hash
echo "Desktop publisher log: $run_log"
log_details() {
  /usr/bin/perl -pe '
    for my $key (keys %ENV) {
      next unless $key =~ /(?:TOKEN|PASSWORD|SECRET|API_KEY|SIGN_IDENTITY|signing_hash)/;
      my $secret = $ENV{$key};
      s/\Q$secret\E/[redacted]/gi if length $secret >= 8;
    }
    s{(https?://)[^/\s]+@}{${1}[redacted]@}gi;
    s{[^\s"\x27]+\.p8\b}{[private key path]}gi;
    s{((?:authorization:\s*(?:bearer|basic)\s+|(?:token|password|api[_-]?key)[=:]\s*))[^\s",]+}{${1}[redacted]}gi;
  ' >> "$run_log"
}
work=""
mount=""
publication=""
mounted=false
cleanup() {
  if $mounted && ! hdiutil detach "$mount"; then
    echo "The disk image is still mounted at $mount." >&2
    work=""
  fi
  if [[ -n $work ]]; then
    cd "$repo"
    git -C "$repo" worktree remove --force "$work/source" 2>/dev/null || true
    rm -rf "$work"
  fi
  if [[ -n $publication ]]; then rm -rf "$publication"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
work=$(mktemp -d "$(dirname "$repo")/.nuko-desktop-build.XXXXXX")
mount="$work/mount"

fetch=(git -C "$repo" fetch --no-tags origin refs/heads/main:refs/remotes/origin/main)
# One retry: another job fetching into the same checkout at once can fail this fetch.
printf '$ %s\n' "${fetch[*]}" | log_details
"${fetch[@]}" 2>&1 | log_details || { sleep $((2 + RANDOM % 4)); "${fetch[@]}" 2>&1 | log_details; }
commit=$(git -C "$repo" rev-parse 'origin/main^{commit}')
if ! git -C "$repo" cat-file -e "$commit:scripts/lib/nuko/macUpdateFeed.ts" 2>/dev/null; then
  echo 'Desktop publishing is waiting for the update feed support on origin/main.'
  exit 0
fi
manifest="$work/latest-mac.yml"
status=$(curl --silent --show-error --max-time 30 --output "$manifest" --write-out '%{http_code}' "$feed/latest-mac.yml")
case "$status" in
  200) ;;
  404) : > "$manifest" ;;
  *) echo "Update manifest returned HTTP $status." >&2; exit 1 ;;
esac
published_commit=$(awk '/^# commit: / { print $3; exit }' "$manifest")
published_version=$(awk '/^version: / { print $2; exit }' "$manifest")
version_floor="$state/highest-$arch-version"
highest_version=""
if [[ -f $version_floor ]]; then highest_version=$(cat "$version_floor"); fi
version_pattern='^[0-9]+\.[0-9]+\.[0-9]+$'
if [[ $status == 200 && ! $published_version =~ $version_pattern ]] ||
   [[ -f $version_floor && ! $highest_version =~ $version_pattern ]]; then
  echo 'The desktop version record is missing or invalid.' >&2
  exit 1
fi
remember_version() {
  local record
  record=$(mktemp "$state/.version.XXXXXX")
  printf '%s\n' "$1" > "$record"
  mv -f "$record" "$version_floor"
}
ensure_nightly_manifest() {
  local link="$publish_dir/nightly-mac.yml"
  if [[ $(readlink "$link" 2>/dev/null || true) != latest-mac.yml ]]; then
    ln -s latest-mac.yml "$publication/nightly-mac.yml"
    mv -fh "$publication/nightly-mac.yml" "$link"
  fi
}
mkdir -p "$publish_dir"
publication=$(mktemp -d "$(dirname "$NUKO_DESKTOP_UPDATE_DIRECTORY")/.nuko-publication.XXXXXX")
if [[ $commit == "$published_commit" && -f $publish_dir/Nuko-$published_version-$arch.zip ]]; then
  newest=$(printf '%s\n' "$highest_version" "$published_version" | /usr/bin/sort -V | tail -1)
  if [[ $newest != "$highest_version" ]]; then remember_version "$newest"; fi
  ensure_nightly_manifest
  echo "Desktop update already published for $commit."
  exit 0
fi
# Releases go out in batches, like T3 Code's nightlies: the feed manifest's age is the gap.
gap_hours=${NUKO_RELEASE_INTERVAL_HOURS:-6}
[[ $gap_hours =~ ^[0-9]+$ ]] || gap_hours=6
if [[ -f $publish_dir/latest-mac.yml ]]; then
  due=$(($(stat -f %m "$publish_dir/latest-mac.yml") + 10#$gap_hours * 3600))
  if (($(date +%s) < due)); then
    echo "batched: next release after $(TZ=America/New_York date -r "$due" '+%b %-d %-I:%M %p') ET"
    exit 0
  fi
fi

verifier="$HOME/.nuko/maintenance/acceptance.ts"
if [[ ! -f "$verifier" ]]; then verifier="$state/verifier/acceptance.ts"; fi
reason="$work/reason"
status=0
after=$published_commit
if [[ $commit == "$published_commit" ]]; then after="$commit^1"; fi
commit=$(mise exec "node@$node_version" -- node "$verifier" newest-passed "$repo" "$after" 2>"$reason") || status=$?
cat "$reason"
if [[ $status == 3 ]]; then exit 0; fi
if [[ $status != 0 || ! $commit =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Could not choose a commit whose checks passed.' >&2
  exit 1
fi
if ! mise exec "node@$node_version" -- node "$verifier" "$repo" "$commit" "$HOME/.nuko" 2>&1 | log_details; then
  echo 'The desktop release failed the upstream acceptance check. Run ~/.nuko/maintenance/nightly.sh accept on a Nuko host to verify and accept upstream commits on Nuko main now.' >&2
  exit 1
fi
git -C "$repo" worktree add --quiet --detach "$work/source" "$commit" 2>&1 | log_details
cd "$work/source"
if ! mise exec "node@$node_version" -- vp install --frozen-lockfile 2>&1 | log_details; then
  echo 'Could not install desktop build dependencies.' >&2
  exit 1
fi
installed=${NUKO_DESKTOP_INSTALLED_APP:-/Applications/Nuko.app}
installed_version=0.0.0
if [[ -d $installed ]]; then
  installed_version=$(plutil -extract CFBundleShortVersionString raw "$installed/Contents/Info.plist")
fi

version=$(mise exec "node@$node_version" -- node --input-type=module -e '
  import { readFileSync } from "node:fs";
  const source = JSON.parse(readFileSync("apps/desktop/package.json")).version;
  const versions = [source, ...process.argv.slice(1).filter(Boolean)].map((version) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
    if (!match) throw new Error("Invalid desktop version");
    return match.slice(1).map(Number);
  });
  versions.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  const [major, minor, patch] = versions[0];
  console.log([major, minor, patch + 1].join("."));
' "$installed_version" "$published_version" "$highest_version")

echo "Building Nuko $version for $commit."
out="$work/artifacts"
if ! mise exec "node@$node_version" -- vp run dist:desktop:dmg --arch "$arch" --build-version "$version" --output-dir "$out" 2>&1 |
  log_details; then
  echo 'The signed desktop build failed.' >&2
  exit 1
fi
name="Nuko-$version-$arch"
dmg="$out/$name.dmg"
# The existing notarization flow staples both the app bundle and its installer.
if ! scripts/nuko/notarize-mac.sh "$dmg" 2>&1 |
  log_details; then
  echo 'Desktop notarization failed.' >&2
  exit 1
fi
mkdir "$mount"
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$out/notarized/$name.dmg" >/dev/null
mounted=true
app="$mount/Nuko.app"
if ! awk -v url="$NUKO_DESKTOP_UPDATE_URL" '$1 == "url:" && $2 == url { found=1 } END { exit !found }' "$app/Contents/Resources/app-update.yml"; then
  echo 'The signed app does not contain the configured update feed.' >&2
  exit 1
fi
zip="$name.zip"
ditto -c -k --keepParent "$app" "$work/$zip"
hdiutil detach "$mount" >/dev/null
mounted=false
sha=$(openssl dgst -sha512 -binary "$work/$zip" | openssl base64 -A)
size=$(stat -f %z "$work/$zip")
cat > "$manifest" <<MANIFEST
# commit: $commit
version: $version
files:
  - url: $zip
    sha512: $sha
    size: $size
path: $zip
sha512: $sha
releaseDate: '$(date -u +%Y-%m-%dT%H:%M:%SZ)'
MANIFEST

# Stage on the feed filesystem and make the manifest visible last.
cp "$work/$zip" "$manifest" "$publication/"
remember_version "$version"
ensure_nightly_manifest
mv "$publication/$zip" "$publish_dir/$zip"
mv "$publication/latest-mac.yml" "$publish_dir/latest-mac.yml"
curl --fail --silent --show-error --max-time 30 "$feed/latest-mac.yml" | cmp -s "$manifest" -
# Keep the two newest versioned ZIPs for this architecture.
for archive in "$publish_dir"/Nuko-*-"$arch".zip; do
  basename "$archive"
done | /usr/bin/perl -ne '
  push @files, [$&, $1, $2, $3] if /^Nuko-(\d+)\.(\d+)\.(\d+)-[^.]+\.zip$/;
  END {
    @files = sort { $b->[1] <=> $a->[1] || $b->[2] <=> $a->[2] || $b->[3] <=> $a->[3] } @files;
    print "$_->[0]\n" for @files[2 .. $#files];
  }
' | while IFS= read -r archive; do rm -f "$publish_dir/$archive"; done
echo "Published notarized Nuko $version for $commit."
