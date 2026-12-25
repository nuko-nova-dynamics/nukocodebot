#!/bin/bash
set -euo pipefail

repo=$(cd "${1:?Supply the path to the Nuko checkout}" && pwd)
config=${2:?Supply the path to the publisher configuration}
source "$config"
: "${NUKO_IOS_APP_ID:?Set the App Store Connect app ID in the publisher configuration}"
: "${NUKO_IOS_TESTFLIGHT_GROUP:?Set the internal TestFlight group ID in the publisher configuration}"
: "${NUKO_IOS_APP_STORE_PROFILE:?Set the App Store provisioning profile path in the publisher configuration}"
: "${NUKO_IOS_DISTRIBUTION_KEY:?Set the distribution private key path in the publisher configuration}"
: "${NUKO_IOS_DISTRIBUTION_CERTIFICATE:?Set the distribution certificate path in the publisher configuration}"
if [[ -n ${ASC_PROFILE:-} ]]; then export ASC_PROFILE; fi
# Only once the App ID has the Time Sensitive Notifications capability and the profile includes it.
if [[ ${NUKO_IOS_TIME_SENSITIVE:-} == 1 ]]; then export NUKO_IOS_TIME_SENSITIVE; fi
# Only once the App ID has Communication Notifications and the extension App ID has its profile.
extension_args=()
if [[ ${NUKO_IOS_BOT_AVATARS:-} == 1 ]]; then
  : "${NUKO_IOS_APP_STORE_EXTENSION_PROFILE:?Set the App Store profile path for the notification extension}"
  export NUKO_IOS_BOT_AVATARS
  extension_args=(--extension-profile "$NUKO_IOS_APP_STORE_EXTENSION_PROFILE")
fi
export PATH="$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# launchd starts jobs without a locale, and CocoaPods fails without UTF-8.
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
node_version=26.13.1
# TestFlight builds expire after 90 days; upload the same commit again before that.
refresh_days=60

state="$HOME/Library/Application Support/Nuko iOS Publisher"
umask 077
mkdir -p "$state/runs"
# Runs every 30 minutes, so diagnostics are kept for two weeks.
find "$state/runs" -type f -mtime +14 -delete 2>/dev/null || true
exec 9>>"$state/publisher.lock"
if ! /usr/bin/perl -e 'use Fcntl qw(:flock); flock(STDIN, LOCK_EX | LOCK_NB) or exit 1' <&9; then
  echo 'The iOS publisher is locked.' >&2
  exit 1
fi
run_log=$(mktemp "$state/runs/publish.XXXXXX")
echo "iOS publisher log: $run_log"
log_details() {
  /usr/bin/perl -pe '
    for my $key (keys %ENV) {
      next unless $key =~ /(?:TOKEN|PASSWORD|SECRET|API_KEY)/;
      my $secret = $ENV{$key};
      s/\Q$secret\E/[redacted]/gi if length $secret >= 8;
    }
    s{(https?://)[^/\s]+@}{${1}[redacted]@}gi;
    s{[^\s"\x27]+\.(?:p8|p12|key)\b}{[private key path]}gi;
    s{((?:authorization:\s*(?:bearer|basic)\s+|(?:token|password|api[_-]?key)[=:]\s*))[^\s",]+}{${1}[redacted]}gi;
  ' >> "$run_log"
}
work=""
cleanup() {
  if [[ -n $work ]]; then
    cd "$repo"
    git -C "$repo" worktree remove --force "$work/source" 2>/dev/null || true
    rm -rf "$work"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

branch=${NUKO_IOS_PUBLISH_BRANCH:-main}
fetch=(git -C "$repo" fetch --no-tags origin "refs/heads/$branch:refs/remotes/origin/$branch")
# One retry: another job fetching into the same checkout at once can fail this fetch.
printf '$ %s\n' "${fetch[*]}" | log_details
"${fetch[@]}" 2>&1 | log_details || { sleep $((2 + RANDOM % 4)); "${fetch[@]}" 2>&1 | log_details; }
commit=$(git -C "$repo" rev-parse "origin/$branch^{commit}")
# Turning on Bot avatars changes the build, so the same commit uploads again.
build_identity=$commit
if [[ ${NUKO_IOS_BOT_AVATARS:-} == 1 ]]; then build_identity="$commit+bot-avatars"; fi
if ! git -C "$repo" cat-file -e "$commit:scripts/nuko/update-ios-testflight.sh" 2>/dev/null; then
  echo "TestFlight publishing is waiting for its support on origin/$branch."
  exit 0
fi
record="$state/uploaded-commit"
# "<commit> <build number>" of an upload that has not reached the group yet.
pending="$state/pending-upload"

# Prints the build's processing state, or ACCEPTED when Apple has the file but no build yet.
pending_state() {
  local number=$1 found
  found=$(mktemp "$state/runs/build.XXXXXX")
  if asc builds info --app "$NUKO_IOS_APP_ID" --build-number "$number" --platform IOS \
    --output json > "$found" 2> >(log_details); then
    log_details < "$found"
    jaq -r '.data.id + " " + .data.attributes.processingState' "$found"
    rm -f "$found"
    return
  fi
  if ! asc builds uploads list --app "$NUKO_IOS_APP_ID" --platform IOS --cf-bundle-version "$number" \
    --output json > "$found" 2> >(log_details); then
    rm -f "$found"
    return 1
  fi
  log_details < "$found"
  if jaq -e 'any(.data[]; .attributes.state.state == "PROCESSING" or .attributes.state.state == "COMPLETE")' \
    "$found" >/dev/null; then
    echo "- ACCEPTED"
  else
    echo "- ABSENT"
  fi
  rm -f "$found"
}

# Records the pending upload once its build is valid and in the group. Exit status:
# 0 recorded, 2 Apple is still processing it, 3 Apple has no usable build, 1 error.
finish_pending() {
  local pending_commit number build_id processing groups
  read -r pending_commit number < "$pending"
  read -r build_id processing < <(pending_state "$number") || return 1
  case $processing in
    VALID) ;;
    PROCESSING | ACCEPTED) return 2 ;;
    ABSENT) return 3 ;;
    *) echo "App Store Connect finished processing build $number as $processing." >&2; return 3 ;;
  esac
  groups=$(mktemp "$state/runs/groups.XXXXXX")
  # Apple adds every build to a group with access to all builds and refuses explicit assignment.
  if ! asc builds groups list --build-id "$build_id" --output json > "$groups" 2> >(log_details); then
    rm -f "$groups"
    return 1
  fi
  log_details < "$groups"
  if ! rg -Fq "\"$NUKO_IOS_TESTFLIGHT_GROUP\"" "$groups"; then
    rm -f "$groups"
    echo "Build $number is processed but not in the TestFlight group." >&2
    echo 'Give the group access to all builds in App Store Connect.' >&2
    return 1
  fi
  rm -f "$groups"
  printf '%s\n' "$pending_commit" > "$record.next"
  mv -f "$record.next" "$record"
  rm -f "$pending"
  echo "Nuko build $number for $pending_commit is in TestFlight."
}

# Settle an upload an earlier run left unfinished before building anything new.
if [[ -f $pending ]]; then
  status=0
  finish_pending || status=$?
  case $status in
    0) ;;
    2) echo "TestFlight is still processing build $(cut -d ' ' -f 2 "$pending")."; exit 0 ;;
    3) rm -f "$pending" ;;
    *) echo 'Could not check the unfinished TestFlight upload.' >&2; exit 1 ;;
  esac
fi
if [[ -f $record && $(cat "$record") == "$build_identity" ]] &&
   [[ -n $(find "$record" -mtime -"$refresh_days" 2>/dev/null) ]]; then
  echo "TestFlight build already uploaded for $commit."
  exit 0
fi

# Testers get at most one build every 3 hours, and a failing build is not retried sooner.
attempt="$state/last-build-attempt"
if [[ -n $(find "$attempt" -mmin -180 2>/dev/null) ]]; then
  echo "The last TestFlight build is under 3 hours old; $commit waits for a later run."
  exit 0
fi

verifier="$HOME/.nuko/maintenance/acceptance.ts"
if [[ ! -f "$verifier" ]]; then verifier="$state/verifier/acceptance.ts"; fi
if [[ $branch == main ]]; then
  after=""
  if [[ -f $record ]]; then
    # The uploaded build can come from another branch: never publish older main than it holds.
    after=$(git -C "$repo" merge-base "$(cut -d + -f 1 "$record")" "$commit") || {
      echo 'Could not compare the uploaded build with Nuko main.' >&2
      exit 1
    }
    if [[ $commit == "$after" ]]; then after="$commit^1"; fi
  fi
  reason="$state/newest-passed.log"
  status=0
  tip=$commit
  commit=$(mise exec "node@$node_version" -- node "$verifier" newest-passed "$repo" "$after" 2>"$reason") || status=$?
  cat "$reason"
  if [[ $status == 3 ]]; then exit 0; fi
  if [[ $status != 0 || ! $commit =~ ^[a-f0-9]{40}$ ]]; then
    echo 'Could not choose a commit whose checks passed.' >&2
    exit 1
  fi
  build_identity=${build_identity/$tip/$commit}
fi
if ! mise exec "node@$node_version" -- node "$verifier" "$repo" "$commit" "$HOME/.nuko" 2>&1 | log_details; then
  echo 'The iOS release failed the upstream acceptance check. Run ~/.nuko/maintenance/nightly.sh accept on a Nuko host to verify and accept upstream commits on Nuko main now.' >&2
  exit 1
fi

touch "$attempt"
work=$(mktemp -d "$(dirname "$repo")/.nuko-ios-build.XXXXXX")
git -C "$repo" worktree add --quiet --detach "$work/source" "$commit" 2>&1 | log_details
cd "$work/source"
if ! mise exec "node@$node_version" -- vp install --frozen-lockfile 2>&1 | log_details; then
  echo 'Could not install iOS build dependencies.' >&2
  exit 1
fi

# App Store Connect rejects a build number it has seen; also count uploads still processing.
build_number=$(asc builds next-build-number --app "$NUKO_IOS_APP_ID" --platform IOS --output json |
  /usr/bin/plutil -extract nextBuildNumber raw -o - -)
highest="$state/highest-build-number"
if [[ -f $highest ]] && (( $(cat "$highest") >= build_number )); then
  build_number=$(( $(cat "$highest") + 1 ))
fi
[[ $build_number =~ ^[1-9][0-9]*$ ]] || { echo 'Could not choose a build number.' >&2; exit 1; }

echo "Building Nuko for TestFlight, build $build_number, from $commit."
if ! scripts/nuko/build-ios.sh --profile "$NUKO_IOS_APP_STORE_PROFILE" \
  --identity "$NUKO_IOS_DISTRIBUTION_KEY" --certificate "$NUKO_IOS_DISTRIBUTION_CERTIFICATE" \
  --build-number "$build_number" --output "$work/out" ${extension_args[@]+"${extension_args[@]}"} \
  2>&1 | log_details; then
  echo 'The iOS build failed.' >&2
  exit 1
fi
printf '%s\n' "$build_number" > "$highest"
printf '%s %s\n' "$build_identity" "$build_number" > "$pending"

notes="Nuko $branch at ${commit:0:12}: $(git -C "$repo" log -1 --format=%s "$commit")"
if ! asc builds upload --app "$NUKO_IOS_APP_ID" --ipa "$work/out/export/Nuko.ipa" \
  --test-notes "$notes" --locale en-US --wait --output json > "$work/upload.json" 2> >(log_details); then
  echo 'The TestFlight upload did not finish; the next run checks it before building again.' >&2
  exit 1
fi
log_details < "$work/upload.json"
status=0
finish_pending || status=$?
case $status in
  0) ;;
  2) echo "TestFlight is still processing build $build_number; the next run finishes it." ;;
  *) exit 1 ;;
esac
