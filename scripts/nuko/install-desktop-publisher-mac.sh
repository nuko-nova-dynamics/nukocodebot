#!/bin/bash
set -euo pipefail

repo=$(cd "${1:?Supply the path to the persistent Nuko checkout}" && pwd)
config_arg=${2:?Supply the path to the publisher configuration}
config="$(cd "$(dirname "$config_arg")" && pwd)/$(basename "$config_arg")"
source "$config"
: "${NUKO_DESKTOP_UPDATE_DIRECTORY:?Set the local feed directory in the publisher configuration}"
: "${NUKO_DESKTOP_UPDATE_URL:?Set the tailnet feed URL in the publisher configuration}"
feed_port=${NUKO_DESKTOP_FEED_PORT:-9473}
https_port=${NUKO_DESKTOP_FEED_HTTPS_PORT:-9443}
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
label=com.nukonova.nuko.desktop-publisher
domain="gui/$(id -u)"
state="$HOME/Library/Application Support/Nuko Desktop Publisher"
agent="$HOME/Library/LaunchAgents/$label.plist"
here="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$state" "$(dirname "$agent")" "$NUKO_DESKTOP_UPDATE_DIRECTORY"
mkdir -p "$state/verifier"
for file in acceptance.ts maintenance.ts merge.ts; do
  install -m 600 "$here/$file" "$state/verifier/$file"
done
install -m 700 "$here/update-desktop-mac.sh" "$state/publish.sh"
plist=$(mktemp "$state/launch-agent.XXXXXX")
trap 'rm -f "$plist"' EXIT
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -json '[]' "$plist"
plutil -insert ProgramArguments.0 -string "$state/publish.sh" "$plist"
plutil -insert ProgramArguments.1 -string "$repo" "$plist"
plutil -insert ProgramArguments.2 -string "$config" "$plist"
# A run with nothing new on main only fetches and reads the feed manifest.
plutil -insert StartInterval -integer 1800 "$plist"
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

serve_label=com.nukonova.nuko.desktop-feed
serve_agent="$HOME/Library/LaunchAgents/$serve_label.plist"
plutil -create xml1 "$plist"
plutil -insert Label -string "$serve_label" "$plist"
plutil -insert ProgramArguments -json '["/usr/bin/python3","-m","http.server","--bind","127.0.0.1","--directory"]' "$plist"
plutil -insert ProgramArguments.6 -string "$NUKO_DESKTOP_UPDATE_DIRECTORY" "$plist"
plutil -insert ProgramArguments.7 -string "$feed_port" "$plist"
plutil -insert KeepAlive -bool YES "$plist"
plutil -lint "$plist"
if launchctl print "$domain/$serve_label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$serve_label"
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    launchctl print "$domain/$serve_label" >/dev/null 2>&1 || break
    sleep 1
  done
fi
install -m 600 "$plist" "$serve_agent"
launchctl bootstrap "$domain" "$serve_agent"
tailscale serve --bg --https="$https_port" "http://127.0.0.1:$feed_port"
