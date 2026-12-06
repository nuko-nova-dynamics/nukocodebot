# Nuko iPhone signing & TestFlight runbook

Runbook for building, signing, and distributing Nuko for iOS (`scripts/nuko/build-ios.sh`, `scripts/nuko/update-ios-testflight.sh`, `scripts/nuko/install-ios-publisher-mac.sh`).

## Apple account identifiers

| Item                          | Value                                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| App ID / bundle ID            | `com.nukonova.nuko` (seed `8NTMP8848J`, paid team; personal-team strips push entitlement)                                        |
| Notification extension App ID | `com.nukonova.nuko.notifications` (used when `NUKO_IOS_BOT_AVATARS=1`; no App Group, no extra capabilities)                      |
| App Store Connect app         | `Nuko Nova`, app ID `6840545585` (`Nuko` was taken globally; home screen displays `Nuko`)                                        |
| Internal tester group         | `Julio` (must have access to all builds; Apple rejects manual per-build adds)                                                    |
| Export compliance             | `ITSAppUsesNonExemptEncryption = false` (OS HTTPS only; update if custom encryption is added)                                    |
| Signing separation            | APNs `.p8` key stays on the server; `asc` API key and Apple Distribution cert/profile stay outside the checkout on the build Mac |

## Build prerequisites

- Build from a clean checkout with no root `.env` / `.env.local` and no inherited Clerk, relay, Expo owner, EAS project, or EAS updates env vars (keeps OTA disabled and bundles JS locally).
- Ad hoc and TestFlight builds omit WidgetKit/Live Activity/Share extensions and Clerk Apple Sign In.

## Provisioning with `asc`

```sh
asc auth login --name nuko --key-id "$ASC_KEY_ID" --issuer-id "$ASC_ISSUER_ID" \
  --private-key "$ASC_API_KEY_PATH"
export ASC_PROFILE=nuko

asc bundle-ids list --identifier com.nukonova.nuko --output json
asc devices list --platform IOS --status ENABLED --output json
asc certificates list --certificate-type DISTRIBUTION,IOS_DISTRIBUTION --output table
```

Register a missing iPhone with `asc devices register --name "$IPHONE_NAME" --udid "$IPHONE_UDID" --platform IOS`. To mint a new Distribution certificate (with tracing off, `umask 077`, outside the checkout):

```sh
signing_dir="$(mktemp -d "${TMPDIR:-/tmp}/nuko-signing.XXXXXX")"
asc certificates create --certificate-type DISTRIBUTION --generate-csr \
  --key-out "$signing_dir/distribution.key" --csr-out "$signing_dir/distribution.csr" \
  > "$signing_dir/certificate.json"
CERT_ID="$(jaq -er '.data.id' "$signing_dir/certificate.json")"
jaq -er '.data.attributes.certificateContent' "$signing_dir/certificate.json" \
  | openssl base64 -d -A > "$signing_dir/distribution.cer"
```

Create an ad hoc (`IOS_APP_ADHOC`, with `--device "$DEVICE_RESOURCE_IDS"`) or TestFlight (`IOS_APP_STORE`, no `--device`) profile, then build:

```sh
export PATH="$HOME/.local/share/vite-plus/bin:$PATH"
mise exec node@26.13.1 -- vp install --frozen-lockfile
scripts/nuko/build-ios.sh \
  --profile "$NUKO_IOS_PROFILE_PATH" \
  --identity "$NUKO_IOS_DISTRIBUTION_KEY" \
  --certificate "$NUKO_IOS_DISTRIBUTION_CERTIFICATE" \
  --output "$build_dir"
```

`build-ios.sh` exports for TestFlight automatically when given an App Store profile (no device list). Use `--prepare-only` to generate the Xcode project without signing assets.

## Updates through TestFlight

Internal builds go to group `Julio` without App Review. Apple expires TestFlight builds after 90 days; the publisher re-uploads unchanged `main` after 60 days.

### Bot avatars in alerts

To enable `NUKO_IOS_BOT_AVATARS=1`:

1. Enable **Communication Notifications** (and **Time Sensitive Notifications** if desired) on `com.nukonova.nuko` via the Apple Developer Portal or `asc web bundle-ids capabilities enable` — the public App Store Connect API cannot set these capabilities.
2. Register `com.nukonova.nuko.notifications` (no capabilities needed).
3. Regenerate the app's provisioning profiles (capability changes invalidate existing ones) and create matching profiles for `com.nukonova.nuko.notifications` with the same Distribution certificate.
4. Set `NUKO_IOS_BOT_AVATARS=1` and `NUKO_IOS_APP_STORE_EXTENSION_PROFILE` (or `--extension-profile` for ad hoc).

Caveat: Communication Notifications bypass iOS Scheduled Summary by default.

### Moving between ad hoc and TestFlight

Both builds share bundle ID `com.nukonova.nuko`, team, and production push, so installing TestFlight over ad hoc (or vice versa) preserves app data and keychain pairings. Open Nuko once after switching so any rotated APNs device token is sent to paired servers.
