#!/bin/bash
set -euo pipefail

repo=$(cd "${1:?Supply the path to the persistent Nuko checkout}" && pwd)
config_arg=${2:?Supply the path to the publisher configuration}
config="$(cd "$(dirname "$config_arg")" && pwd)/$(basename "$config_arg")"
source "$config"
: "${NUKO_IOS_APP_ID:?Set the App Store Connect app ID in the publisher configuration}"
label=com.nukonova.nuko.ios-publisher
domain="gui/$(id -u)"
state="$HOME/Library/Application Support/Nuko iOS Publisher"
agent="$HOME/Library/LaunchAgents/$label.plist"
here="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$state/verifier" "$(dirname "$agent")"
for file in acceptance.ts maintenance.ts merge.ts; do
  install -m 600 "$here/$file" "$state/verifier/$file"
done
install -m 700 "$here/update-ios-testflight.sh" "$state/publish.sh"
plist=$(mktemp "$state/launch-agent.XXXXXX")
trap 'rm -f "$plist"' EXIT
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -json '[]' "$plist"
plutil -insert ProgramArguments.0 -string "$state/publish.sh" "$plist"
plutil -insert ProgramArguments.1 -string "$repo" "$plist"
plutil -insert ProgramArguments.2 -string "$config" "$plist"
# An hour after the desktop publisher, so the two builds rarely overlap.
plutil -insert StartCalendarInterval -json '{"Hour":9,"Minute":30}' "$plist"
plutil -insert ProcessType -string Background "$plist"
plutil -insert LowPriorityIO -bool YES "$plist"
plutil -insert StandardOutPath -string "$state/publisher.log" "$plist"
plutil -insert StandardErrorPath -string "$state/publisher.log" "$plist"
plutil -lint "$plist"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
  # bootout returns before launchd forgets the job, and bootstrap fails until it does.
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    launchctl print "$domain/$label" >/dev/null 2>&1 || break
    sleep 1
  done
fi
install -m 600 "$plist" "$agent"
launchctl bootstrap "$domain" "$agent"
