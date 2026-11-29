#!/bin/bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage:
  scripts/nuko/build-ios.sh --prepare-only
  scripts/nuko/build-ios.sh --profile PATH --identity KEY --certificate CER [--device UDID] [--output DIR]

Use an existing production ad hoc profile and Apple Distribution private key and certificate.
Pass --device to print the install command for one iPhone. Otherwise the script prints
a command for each device in the profile.
USAGE
}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

archive_and_export() {
  set -euo pipefail
  local output=$1 team=$2 profile_id=$3 fingerprint=$4
  local archive="$output/Nuko.xcarchive" options="$output/ExportOptions.plist"
  xcodebuild archive -workspace ios/Nuko.xcworkspace -scheme Nuko -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive"
  asc xcode export-options generate --archive-path "$archive" \
    --method release-testing --signing-style manual --team-id "$team" --output-path "$options"
  /usr/libexec/PlistBuddy -c "Set :provisioningProfiles:com.nukonova.nuko $profile_id" "$options"
  /usr/libexec/PlistBuddy -c "Set :signingCertificate $fingerprint" "$options"
  xcodebuild -exportArchive -archivePath "$archive" -exportPath "$output/export" \
    -exportOptionsPlist "$options"
}

profile="" identity="" certificate="" device="" output=""
prepare_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --prepare-only) prepare_only=1; shift ;;
    --profile|--identity|--certificate|--device|--output)
      [[ $# -ge 2 && -n "$2" ]] || fail "$1 needs a value."
      case "$1" in
        --profile) profile=$2 ;;
        --identity) identity=$2 ;;
        --certificate) certificate=$2 ;;
        --device) device=$2 ;;
        --output) output=$2 ;;
      esac
      shift 2 ;;
    *) usage >&2; fail "Unknown argument: $1" ;;
  esac
done

[[ "$(uname -s)" == Darwin ]] || fail "Build the iPhone app on a Mac with Xcode."
repo="$(cd -- "$(dirname -- "$0")/../.." && pwd -P)"
export PATH="$HOME/.local/share/vite-plus/bin:$PATH"
node_version=$(/usr/bin/plutil -extract engines.node raw -o - "$repo/package.json")
umask 077
if [[ -z "$output" ]]; then
  output="$(mktemp -d "${TMPDIR:-/tmp}/nuko-ios.XXXXXX")"
else
  mkdir -p -- "$output"
  output="$(cd -- "$output" && pwd -P)"
fi

signing_dir="$(mktemp -d "${TMPDIR:-/tmp}/nuko-ios-signing.XXXXXX")"
trap 'rm -rf -- "$signing_dir"' EXIT

absolute_path() {
  printf '%s/%s\n' "$(cd -- "$(dirname -- "$1")" && pwd -P)" "$(basename -- "$1")"
}

if [[ "$prepare_only" == 0 ]]; then
  [[ -f "$profile" && -f "$identity" && -f "$certificate" ]] || {
    usage >&2
    fail "Supply the profile, private key and distribution certificate."
  }
  [[ ! -e "$output/Nuko.xcarchive" && ! -e "$output/ExportOptions.plist" &&
     ! -e "$output/export" && ! -e "$output/Payload" ]] ||
    fail "Use an output directory without an existing Nuko archive, export or unpacked app."
  profile="$(absolute_path "$profile")"
  identity="$(absolute_path "$identity")"
  certificate="$(absolute_path "$certificate")"

  profile_plist="$signing_dir/profile.plist"
  security cms -D -i "$profile" > "$profile_plist"
  read_profile() { /usr/bin/plutil -extract "$1" raw -o - "$profile_plist"; }
  [[ "$(read_profile Entitlements.aps-environment)" == production ]] ||
    fail "The profile must allow production push."
  [[ "$(read_profile Entitlements.get-task-allow)" == false ]] ||
    fail "Use a distribution profile."
  team="$(read_profile TeamIdentifier.0)"
  prefix="$(read_profile ApplicationIdentifierPrefix.0)"
  [[ -n "$team" && "$(read_profile Entitlements.application-identifier)" == "$prefix.com.nukonova.nuko" ]] ||
    fail "The profile is for a different app."
  profile_id="$(read_profile UUID)"
  /usr/bin/plutil -extract ProvisionedDevices json -o "$signing_dir/devices.json" "$profile_plist" ||
    fail "Use an ad hoc profile with registered iPhones."
  mise exec "node@$node_version" -- node -e '
    const fs = require("node:fs");
    const [path, requested] = process.argv.slice(1);
    const devices = JSON.parse(fs.readFileSync(path, "utf8"));
    const allowed = devices.filter((udid) => !requested || udid.toLowerCase() === requested.toLowerCase());
    if (!allowed.length) process.exit(1);
    process.stdout.write(allowed.join("\n") + "\n");
  ' "$signing_dir/devices.json" "$device" > "$signing_dir/install-devices" ||
    fail "The profile does not include an eligible device."

  fingerprint="$(openssl x509 -inform DER -in "$certificate" -noout -fingerprint -sha1 |
    awk -F= '{ gsub(/:/, "", $2); print $2 }')"
  [[ "$fingerprint" =~ ^[[:xdigit:]]{40}$ ]] || fail "Could not read the distribution certificate."
  openssl rand -hex 32 > "$signing_dir/password"
  asc certificates export --certificate "$certificate" --private-key "$identity" \
    --password-file "$signing_dir/password" --p12-out "$signing_dir/identity.p12" >/dev/null
  export NUKO_APPLE_TEAM_ID="$team" NUKO_IOS_PROFILE_UUID="$profile_id"
  export NUKO_IOS_SIGNING_IDENTITY="$fingerprint"
else
  unset NUKO_APPLE_TEAM_ID NUKO_IOS_PROFILE_UUID NUKO_IOS_SIGNING_IDENTITY
fi

export APP_VARIANT=production NUKO_IOS_AD_HOC=1
export EXPO_NO_TELEMETRY=1 EXPO_NO_GIT_STATUS=1 EXPO_OFFLINE=1
NODE_BINARY="$(mise which --tool "node@$node_version" node)"
export NODE_BINARY
cd "$repo/apps/mobile"
if [[ -d ios && ! -f ios/.nuko-ad-hoc-prebuild ]]; then
  fail "apps/mobile/ios already exists. Use a checkout without a generated iOS project."
fi
[[ -z "$(git ls-files ios)" ]] || fail "This checkout has tracked iOS project files."

mise exec "node@$node_version" -- vp exec expo prebuild --platform ios --clean --no-install
touch ios/.nuko-ad-hoc-prebuild
(
  cd ios
  mise exec "node@$node_version" -- pod install
)

if [[ "$prepare_only" == 1 ]]; then
  xcodebuild -list -workspace ios/Nuko.xcworkspace
  printf 'Prepared the iOS project. Archive and export require existing signing assets.\n'
  exit 0
fi

{
  declare -f archive_and_export
  printf '%s\n' 'archive_and_export "$@"'
} > "$signing_dir/build-stage.sh"
asc signing run --identity "$signing_dir/identity.p12" \
  --identity-password-file "$signing_dir/password" --profile "$profile" -- \
  /bin/bash "$signing_dir/build-stage.sh" "$output" "$team" "$profile_id" "$fingerprint"

ipa="$output/export/Nuko.ipa"
app="$output/Payload/Nuko.app"
unzip -q "$ipa" -d "$output"
codesign --verify --deep --strict "$app"
[[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")" == com.nukonova.nuko ]] ||
  fail "The exported app has the wrong bundle ID."
[[ ! -d "$app/PlugIns" ]] || fail "The exported app contains extensions."
security cms -D -i "$app/embedded.mobileprovision" > "$signing_dir/embedded.plist"
[[ "$(/usr/bin/plutil -extract UUID raw -o - "$signing_dir/embedded.plist")" == "$profile_id" ]] ||
  fail "The exported app has a different provisioning profile."
codesign -d --entitlements :- "$app" > "$signing_dir/entitlements.plist" 2>/dev/null
[[ "$(/usr/bin/plutil -extract aps-environment raw -o - "$signing_dir/entitlements.plist")" == production ]] ||
  fail "The exported app does not have the production push entitlement."
/usr/bin/plutil -extract UIBackgroundModes json -o - "$app/Info.plist" | rg -Fq '"remote-notification"' ||
  fail "The exported app does not have background push enabled."
printf 'IPA: %s\n' "$ipa"
while IFS= read -r registered_device; do
  printf 'Install: xcrun devicectl device install app --device %q %q\n' "$registered_device" "$app"
done < "$signing_dir/install-devices"
