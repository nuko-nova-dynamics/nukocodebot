#!/bin/bash
set -euo pipefail

if [[ $# != 1 || $1 != *.dmg || ! -f $1 ]]; then
  echo 'Usage: scripts/nuko/notarize-mac.sh path/to/signed-Nuko.dmg' >&2
  exit 2
fi

dmg="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
output_dir="$(dirname "$dmg")/notarized"
mkdir -p "$output_dir"
work_dir=$(mktemp -d "$output_dir/.nuko-notary.XXXXXX")
mount_dir="$work_dir/mount"
mkdir "$mount_dir"
mounted=false

cleanup() {
  if $mounted && ! hdiutil detach "$mount_dir"; then
    echo "The image is still mounted at $mount_dir." >&2
    return 1
  fi
  rm -rf "$work_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

json_value() {
  plutil -extract "$1" raw -o - -
}

submit_and_wait() {
  local image=$1 reply id status
  local deadline
  reply=$(asc notarization submit --file "$image" --output json)
  id=$(json_value data.id <<< "$reply")
  printf 'Apple submission %s for %s\n' "$id" "$(basename "$image")"
  deadline=$((SECONDS + 1800))
  while (( SECONDS < deadline )); do
    if reply=$(asc notarization status --id "$id" --output json); then
      status=$(json_value data.attributes.status <<< "$reply")
      case "$status" in
        Accepted)
          printf 'Apple submission %s: %s\n' "$id" "$status"
          return 0
          ;;
        'In Progress') ;;
        *)
          printf 'Apple submission %s: %s\n' "$id" "$status" >&2
          asc notarization log --id "$id" --fetch >&2 || true
          return 1
          ;;
      esac
    fi
    sleep 15
  done
  printf 'Apple submission %s did not finish within 30 minutes.\n' "$id" >&2
  asc notarization log --id "$id" --fetch >&2 || true
  return 1
}

codesign --verify --strict "$dmg"
rw_image="$work_dir/writable.dmg"
final_image="$work_dir/$(basename "$dmg")"
hdiutil convert "$dmg" -format UDRW -o "$rw_image"
hdiutil attach -nobrowse -mountpoint "$mount_dir" "$rw_image"
mounted=true
app="$mount_dir/Nuko.app"
codesign --verify --deep --strict "$app"
signing_details=$(codesign --display --verbose=4 "$app" 2>&1)
identity=$(awk '/^Authority=Developer ID Application: / { sub(/^Authority=/, ""); print; exit }' <<< "$signing_details")
if [[ -z $identity || $(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist") != com.nukonova.nuko ]]; then
  echo 'The disk image must contain Nuko.app signed with a Developer ID Application identity.' >&2
  exit 1
fi

# Apple issues a ticket for the app in the first image. Adding it changes the image,
# so the rebuilt disk image needs its own submission and ticket.
submit_and_wait "$dmg"
xcrun stapler staple "$app"
hdiutil detach "$mount_dir"
mounted=false
hdiutil convert "$rw_image" -format UDZO -o "$final_image"
codesign --sign "$identity" --timestamp "$final_image"
submit_and_wait "$final_image"
xcrun stapler staple "$final_image"
xcrun stapler validate "$final_image"
spctl --assess --type open --context context:primary-signature -vv "$final_image"

hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$final_image"
mounted=true
xcrun stapler validate "$app"
spctl --assess --type execute -vv "$app"
hdiutil detach "$mount_dir"
mounted=false

mv -f "$final_image" "$output_dir/"
printf 'Notarized disk image: %s/%s\n' "$output_dir" "$(basename "$dmg")"
