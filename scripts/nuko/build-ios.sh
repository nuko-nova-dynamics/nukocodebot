#!/bin/bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage:
  scripts/nuko/build-ios.sh --prepare-only
  scripts/nuko/build-ios.sh --profile PATH --identity KEY --certificate CER [--device UDID]
    [--build-number N] [--output DIR] [--extension-profile PATH]

Use an existing production profile and Apple Distribution private key and certificate.
An ad hoc profile exports an IPA for its registered iPhones and prints an install command
for each, or for the one passed with --device. An App Store profile exports an IPA for
TestFlight. --build-number sets the app's build number (CFBundleVersion).
With NUKO_IOS_BOT_AVATARS=1 the app also embeds the notification service extension that shows
each Bot's avatar; --extension-profile is then its profile, of the same kind, for
com.nukonova.nuko.notifications.
USAGE
}

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

archive_and_export() {
  set -euo pipefail
  local output=$1 team=$2 profile_id=$3 fingerprint=$4 method=$5 extension_profile_id=${6:-}
  local archive="$output/Nuko.xcarchive" options="$output/ExportOptions.plist"
  xcodebuild archive -workspace ios/Nuko.xcworkspace -scheme Nuko -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive"
  asc xcode export-options generate --archive-path "$archive" \
    --method "$method" --signing-style manual --team-id "$team" --output-path "$options"
  /usr/libexec/PlistBuddy -c "Set :provisioningProfiles:com.nukonova.nuko $profile_id" "$options"
  if [[ -n "$extension_profile_id" ]]; then
    /usr/libexec/PlistBuddy -c "Delete :provisioningProfiles:com.nukonova.nuko.notifications" \
      "$options" 2>/dev/null || true
    /usr/libexec/PlistBuddy -c \
      "Add :provisioningProfiles:com.nukonova.nuko.notifications string $extension_profile_id" "$options"
  fi
  /usr/libexec/PlistBuddy -c "Set :signingCertificate $fingerprint" "$options"
  if [[ "$method" == app-store-connect ]]; then
    # Keep the caller's build number; Xcode would otherwise renumber the export.
    /usr/bin/plutil -replace manageAppVersionAndBuildNumber -bool NO "$options"
  fi
  xcodebuild -exportArchive -archivePath "$archive" -exportPath "$output/export" \
    -exportOptionsPlist "$options"
}

profile="" identity="" certificate="" device="" output="" build_number="" extension_profile=""
prepare_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --prepare-only) prepare_only=1; shift ;;
    --profile|--identity|--certificate|--device|--output|--build-number|--extension-profile)
      [[ $# -ge 2 && -n "$2" ]] || fail "$1 needs a value."
      case "$1" in
        --profile) profile=$2 ;;
        --identity) identity=$2 ;;
        --certificate) certificate=$2 ;;
        --device) device=$2 ;;
        --output) output=$2 ;;
        --build-number) build_number=$2 ;;
        --extension-profile) extension_profile=$2 ;;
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

signing_dir="$(cd -- "$(mktemp -d "${TMPDIR:-/tmp}/nuko-ios-signing.XXXXXX")" && pwd -P)"
keychain="$signing_dir/signing.keychain-db" keychain_listed=0 installed_profiles=() child=""

# Edit the user's keychain search list in place so other entries, including another
# build's keychain, stay as they are now.
remove_keychain_from_search_list() {
  local entry kept=()
  while IFS= read -r entry; do
    entry="${entry#"${entry%%[![:space:]]*}"}"
    entry="${entry//\"/}"
    [[ "$entry" == "$keychain" ]] || kept+=("$entry")
  done < <(security list-keychains -d user)
  if [[ ${#kept[@]} -gt 0 ]]; then
    security list-keychains -d user -s "${kept[@]}"
  else
    security list-keychains -d user -s
  fi
}
cleanup_signing() {
  if [[ $keychain_listed == 1 ]]; then remove_keychain_from_search_list || true; fi
  if [[ -f "$keychain" ]]; then security delete-keychain "$keychain" 2>/dev/null || true; fi
  local installed
  for installed in ${installed_profiles[@]+"${installed_profiles[@]}"}; do rm -f -- "$installed"; done
  rm -rf -- "$signing_dir"
}
# Bash runs a trap only after a foreground child exits, and launchd kills the job soon
# after TERM, so the signing stage runs in its own process group that a signal stops.
stop_on_signal() {
  trap - TERM INT HUP
  if [[ -n "$child" ]]; then
    kill -TERM -- "-$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit "$1"
}
trap cleanup_signing EXIT
trap 'stop_on_signal 143' TERM
trap 'stop_on_signal 130' INT
trap 'stop_on_signal 129' HUP

# `asc signing run` handles one ad hoc profile only, so App Store exports and builds with the
# notification extension get the same temporary keychain and profile install here, removed
# again on exit. The lock keeps these builds from changing the keychain search list or
# profiles at the same time.
run_with_signing() {
  local keychain_secret entry status=0 search_list=()
  local profiles="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
  mkdir -p "$HOME/Library/Caches"
  exec 8>>"$HOME/Library/Caches/nuko-ios-signing.lock"
  if ! /usr/bin/perl -e 'use Fcntl qw(:flock); flock(STDIN, LOCK_EX | LOCK_NB) or exit 1' <&8; then
    echo 'Waiting for another iOS build to finish signing.'
    /usr/bin/perl -e 'use Fcntl qw(:flock); flock(STDIN, LOCK_EX) or exit 1' <&8 ||
      fail "Could not lock iOS signing."
  fi
  keychain_secret="$(openssl rand -hex 32)"
  security create-keychain -p "$keychain_secret" "$keychain"
  security set-keychain-settings -lut 21600 "$keychain"
  security unlock-keychain -p "$keychain_secret" "$keychain"
  security import "$signing_dir/identity.p12" -k "$keychain" -f pkcs12 \
    -P "$(cat "$signing_dir/password")" -T /usr/bin/codesign -T /usr/bin/security >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$keychain_secret" \
    "$keychain" >/dev/null
  while IFS= read -r entry; do
    entry="${entry#"${entry%%[![:space:]]*}"}"
    search_list+=("${entry//\"/}")
  done < <(security list-keychains -d user)
  keychain_listed=1
  security list-keychains -d user -s "$keychain" ${search_list[@]+"${search_list[@]}"}
  mkdir -p "$profiles"
  local source id
  for source in "$profile" ${extension_profile:+"$extension_profile"}; do
    id="$profile_id"
    [[ "$source" == "$profile" ]] || id="$extension_profile_id"
    if [[ ! -e "$profiles/$id.mobileprovision" ]]; then
      installed_profiles+=("$profiles/$id.mobileprovision")
      cp "$source" "$profiles/$id.mobileprovision"
    fi
  done
  set -m
  "$@" < /dev/null 8<&- &
  child=$!
  set +m
  wait "$child" || status=$?
  child=""
  return "$status"
}

absolute_path() {
  printf '%s/%s\n' "$(cd -- "$(dirname -- "$1")" && pwd -P)" "$(basename -- "$1")"
}

bot_avatars=0
[[ "${NUKO_IOS_BOT_AVATARS:-}" == 1 ]] && bot_avatars=1
extension_profile_id=""
if [[ "$prepare_only" == 0 ]]; then
  if [[ "$bot_avatars" == 1 ]]; then
    [[ -f "$extension_profile" ]] ||
      fail "NUKO_IOS_BOT_AVATARS=1 needs --extension-profile for com.nukonova.nuko.notifications."
  else
    [[ -z "$extension_profile" ]] || fail "--extension-profile needs NUKO_IOS_BOT_AVATARS=1."
  fi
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
  if [[ "$bot_avatars" == 1 ]]; then
    /usr/libexec/PlistBuddy -c \
      'Print :Entitlements:com.apple.developer.usernotifications.communication' "$profile_plist" |
      rg -qx true || fail "The profile must allow Communication Notifications."
    extension_profile="$(absolute_path "$extension_profile")"
    extension_plist="$signing_dir/extension-profile.plist"
    security cms -D -i "$extension_profile" > "$extension_plist"
    read_extension() { /usr/bin/plutil -extract "$1" raw -o - "$extension_plist"; }
    [[ "$(read_extension TeamIdentifier.0)" == "$team" &&
       "$(read_extension Entitlements.application-identifier)" == "$prefix.com.nukonova.nuko.notifications" ]] ||
      fail "The extension profile is for a different App ID or team."
    [[ "$(read_extension Entitlements.get-task-allow)" == false ]] ||
      fail "Use a distribution profile for the extension."
    if /usr/bin/plutil -extract ProvisionedDevices raw -o - "$profile_plist" >/dev/null 2>&1; then
      /usr/bin/plutil -extract ProvisionedDevices raw -o - "$extension_plist" >/dev/null 2>&1 ||
        fail "Use an ad hoc extension profile with an ad hoc app profile."
    else
      [[ "$(read_extension Entitlements.beta-reports-active 2>/dev/null)" == true ]] ||
        fail "Use an App Store extension profile with an App Store app profile."
    fi
    extension_profile_id="$(read_extension UUID)"
  fi
  : > "$signing_dir/install-devices"
  if /usr/bin/plutil -extract ProvisionedDevices json -o "$signing_dir/devices.json" "$profile_plist" 2>/dev/null; then
    method=release-testing
    # With the extension, an iPhone can install only if both profiles list it.
    extension_devices=""
    if [[ "$bot_avatars" == 1 ]]; then
      extension_devices="$signing_dir/extension-devices.json"
      /usr/bin/plutil -extract ProvisionedDevices json -o "$extension_devices" "$extension_plist"
    fi
    mise exec "node@$node_version" -- node -e '
      const fs = require("node:fs");
      const [path, requested, extensionPath] = process.argv.slice(1);
      const devices = JSON.parse(fs.readFileSync(path, "utf8"));
      const extension = extensionPath
        ? new Set(JSON.parse(fs.readFileSync(extensionPath, "utf8")).map((udid) => udid.toLowerCase()))
        : null;
      const allowed = devices.filter(
        (udid) =>
          (!requested || udid.toLowerCase() === requested.toLowerCase()) &&
          (!extension || extension.has(udid.toLowerCase())),
      );
      if (!allowed.length) process.exit(1);
      process.stdout.write(allowed.join("\n") + "\n");
    ' "$signing_dir/devices.json" "$device" "$extension_devices" > "$signing_dir/install-devices" ||
      fail "The profiles do not include an eligible device."
  elif [[ "$(read_profile Entitlements.beta-reports-active 2>/dev/null)" == true ]]; then
    method=app-store-connect
    [[ -z "$device" ]] || fail "--device needs an ad hoc profile."
  else
    fail "Use an ad hoc or App Store profile."
  fi

  fingerprint="$(openssl x509 -inform DER -in "$certificate" -noout -fingerprint -sha1 |
    awk -F= '{ gsub(/:/, "", $2); print $2 }')"
  [[ "$fingerprint" =~ ^[[:xdigit:]]{40}$ ]] || fail "Could not read the distribution certificate."
  openssl rand -hex 32 > "$signing_dir/password"
  asc certificates export --certificate "$certificate" --private-key "$identity" \
    --password-file "$signing_dir/password" --p12-out "$signing_dir/identity.p12" >/dev/null
  export NUKO_APPLE_TEAM_ID="$team" NUKO_IOS_PROFILE_UUID="$profile_id"
  export NUKO_IOS_SIGNING_IDENTITY="$fingerprint" NUKO_IOS_EXTENSION_PROFILE_UUID="$extension_profile_id"
else
  unset NUKO_APPLE_TEAM_ID NUKO_IOS_PROFILE_UUID NUKO_IOS_SIGNING_IDENTITY
  unset NUKO_IOS_EXTENSION_PROFILE_UUID
fi
if [[ -n "$build_number" ]]; then
  [[ "$build_number" =~ ^[1-9][0-9]{0,8}$ ]] || fail "--build-number must be a positive integer."
  export NUKO_IOS_BUILD_NUMBER="$build_number"
else
  unset NUKO_IOS_BUILD_NUMBER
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
if [[ "$method" == app-store-connect || "$bot_avatars" == 1 ]]; then
  run_with_signing /bin/bash "$signing_dir/build-stage.sh" \
    "$output" "$team" "$profile_id" "$fingerprint" "$method" "$extension_profile_id"
else
  asc signing run --identity "$signing_dir/identity.p12" \
    --identity-password-file "$signing_dir/password" --profile "$profile" -- \
    /bin/bash "$signing_dir/build-stage.sh" "$output" "$team" "$profile_id" "$fingerprint" "$method"
fi

ipa="$output/export/Nuko.ipa"
app="$output/Payload/Nuko.app"
unzip -q "$ipa" -d "$output"
codesign --verify --deep --strict "$app"
[[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Info.plist")" == com.nukonova.nuko ]] ||
  fail "The exported app has the wrong bundle ID."
[[ -z "$build_number" || "$(/usr/bin/plutil -extract CFBundleVersion raw -o - "$app/Info.plist")" == "$build_number" ]] ||
  fail "The exported app has the wrong build number."
if [[ "$bot_avatars" == 1 ]]; then
  appex="$app/PlugIns/NukoNotificationService.appex"
  [[ "$(ls "$app/PlugIns")" == NukoNotificationService.appex ]] ||
    fail "The exported app must contain only the notification extension."
  [[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$appex/Info.plist")" == com.nukonova.nuko.notifications ]] ||
    fail "The notification extension has the wrong bundle ID."
  [[ "$(/usr/bin/plutil -extract CFBundleVersion raw -o - "$appex/Info.plist")" == "$(/usr/bin/plutil -extract CFBundleVersion raw -o - "$app/Info.plist")" ]] ||
    fail "The notification extension and the app have different build numbers."
  security cms -D -i "$appex/embedded.mobileprovision" > "$signing_dir/extension-embedded.plist"
  [[ "$(/usr/bin/plutil -extract UUID raw -o - "$signing_dir/extension-embedded.plist")" == "$extension_profile_id" ]] ||
    fail "The notification extension has a different provisioning profile."
else
  [[ ! -d "$app/PlugIns" ]] || fail "The exported app contains extensions."
fi
security cms -D -i "$app/embedded.mobileprovision" > "$signing_dir/embedded.plist"
[[ "$(/usr/bin/plutil -extract UUID raw -o - "$signing_dir/embedded.plist")" == "$profile_id" ]] ||
  fail "The exported app has a different provisioning profile."
codesign -d --entitlements :- "$app" > "$signing_dir/entitlements.plist" 2>/dev/null
[[ "$(/usr/bin/plutil -extract aps-environment raw -o - "$signing_dir/entitlements.plist")" == production ]] ||
  fail "The exported app does not have the production push entitlement."
/usr/bin/plutil -extract UIBackgroundModes json -o - "$app/Info.plist" | rg -Fq '"remote-notification"' ||
  fail "The exported app does not have background push enabled."
if [[ "$bot_avatars" == 1 ]]; then
  /usr/libexec/PlistBuddy -c 'Print :com.apple.developer.usernotifications.communication' \
    "$signing_dir/entitlements.plist" | rg -qx true ||
    fail "The exported app does not have the Communication Notifications entitlement."
fi
printf 'IPA: %s\n' "$ipa"
while IFS= read -r registered_device; do
  printf 'Install: xcrun devicectl device install app --device %q %q\n' "$registered_device" "$app"
done < "$signing_dir/install-devices"
