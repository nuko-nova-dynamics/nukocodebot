# Nuko on iPhone with direct push

Pair the iPhone with each Nuko server over Julio’s tailnet, his private Tailscale network. Each server stores the phone’s device token and sends to Apple Push Notification service (APNs) itself. Build one iOS app for registered phones using ad hoc distribution, Apple’s way to install a signed build on specific devices. [P6 and P8](SPEC.md)

## How push works today

1. The app asks iOS for notification permission. On iOS it checks that permission before calling Expo’s `getDevicePushTokenAsync()`, which gets the native APNs device token for this app installation. The app listens for token changes and refreshes registration when it returns to the foreground. It sends the token, its saved device ID, bundle ID, APNs environment and preferences. The relay build infers the APNs environment from the app variant. [Permissions](../../apps/mobile/src/features/agent-awareness/notificationPermissions.ts) · [Token and registration lifecycle](../../apps/mobile/src/features/agent-awareness/remoteRegistration.ts) · [Registration payload](../../apps/mobile/src/features/agent-awareness/registrationPayload.ts)
2. Cloud sign-in supplies a Clerk token. Clerk is the account service used by T3 Connect, upstream’s service for discovering and connecting to cloud-linked servers. The app exchanges that token for relay authorization tied to a device key using DPoP, a proof that the caller holds that key. It posts the registration to the hosted relay at `/v1/mobile/devices`. Live Activities have a separate token and endpoint, `/v1/mobile/live-activities`. The relay authenticates the caller and saves the device against the cloud account. [Cloud account](../../apps/mobile/src/features/cloud/cloudAccountService.ts) · [Relay client](../../packages/client-runtime/src/relay/managedRelay.ts) · [Endpoints](../../packages/contracts/src/relay.ts) · [Relay authorization](../../infra/relay/src/http/Api.ts) · [Device storage](../../infra/relay/src/agentActivity/Devices.ts)
3. A linked server publishes signed thread activity to the relay when activity publishing is enabled. The relay identifies accounts linked to that server, finds eligible registrations and decides what to send. Its Cloudflare Worker runs the relay API and dispatches APNs jobs through Cloudflare Queues. Hyperdrive connects the Worker to its PlanetScale database. Managed tunnels and DNS help clients reach cloud-linked servers. The relay also handles Android through Firebase Cloud Messaging (FCM). The APNs job consumer authenticates to Apple and sends the alert or Live Activity update. [Server publisher](../../apps/server/src/relay/AgentAwarenessRelay.ts) · [Activity publisher](../../infra/relay/src/agentActivity/AgentActivityPublisher.ts) · [APNs delivery](../../infra/relay/src/agentActivity/ApnsDeliveries.ts) · [Cloudflare bindings](../../infra/relay/src/worker.ts) · [Relay deployment](../../infra/relay/README.md#deployment) · [T3 Connect](../internals/06_t3-connect.md)
4. In Nuko’s current configuration the relay URL and Clerk settings are unset. The app skips cloud sign-in, clears its saved relay registration state and shows a Connect requirement in Notifications settings. The server skips publishing when it lacks relay link credentials. Direct pairing and normal in-app sync still work through the server’s own session. Pairing alone produces no remote push registration. [Config placeholders](../../.env.example) · [Mobile build config](../../apps/mobile/app.config.ts) · [Cloud auth gate](../../apps/mobile/src/features/cloud/CloudAuthProvider.tsx) · [Registration cleanup](../../apps/mobile/src/features/agent-awareness/remoteRegistration.ts) · [Notifications settings](../../apps/mobile/src/features/settings/SettingsNotificationsRouteScreen.tsx) · [Server publisher](../../apps/server/src/relay/AgentAwarenessRelay.ts) · [Direct pairing](../../packages/client-runtime/src/connection/onboarding.ts) · [Connect setup](../operations/02_connect-setup.md)

## Register and send from each server

Use the existing direct pairing flow. Nuko’s service listens on loopback, reachable from its own machine. The existing `pair --tailscale` flow gives the phone an HTTPS address on the tailnet and a one-time pairing credential. The app exchanges the credential for an environment session, the server’s record of this client and its permissions. Register over that saved direct connection after pairing and notification opt-in. Use the current scoped session and proof key where the connection uses DPoP. [Nuko service and pairing](../../scripts/nuko/README.md) · [Mobile pairing form](../../apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx) · [Session exchange](../../packages/client-runtime/src/connection/onboarding.ts) · [Session permissions](../internals/04_environment-auth.md)

Add register and unregister remote procedure calls (RPCs) to the Nuko contracts. Require a live, directly paired mobile session with `orchestration:read`. Take the session ID from authenticated server context. The request supplies the token, bundle ID and APNs environment. The app reads the installed binary’s signed push environment through `expo-application` and maps `development` to `sandbox`. The server accepts only its configured bundle ID and environment. Keep APNs tokens variable-length and validate them as hexadecimal data before building the request to Apple. [Nuko contracts](../../packages/contracts/src/nuko.ts) · [Session store](../../apps/server/src/auth/SessionStore.ts) · [Expo Application API](https://docs.expo.dev/versions/v58.0.0/sdk/application/#applicationgetiospushnotificationserviceenvironmentasync) · [Apple on device tokens](https://developer.apple.com/documentation/usernotifications/registering-your-app-with-apns)

- **Store locally.** Use an additive table in the server’s `statev2.sqlite`, keyed by authenticated session ID. Save the current token, bundle ID, environment and last registration time. Refresh the same row on reconnect, foreground and token rotation. Recheck session expiry, revocation and permission before sending. Delete rows for revoked sessions and clean up expired rows. The app keeps notification opt-in per server and exposes registration status there. [Database path](../../apps/server/src/config.ts) · [Session records](../../apps/server/src/persistence/AuthSessions.ts) · [Nuko data rules](SPEC.md#rules-for-every-change)
- **One phone, several servers.** Register independently with each paired server. The same Apple token can appear on several servers. Each sends for its own work. Include the environment ID in each notification so a tap opens the right server. The server that currently runs a bot sends for its work. A standby copy that is only receiving updates generates no push. [Home and standby design](home-and-standby.md) · [Existing relay filter for standby copies](../../apps/server/src/nuko/notifications/relay.ts)
- **Several phones, one server.** Each has its own session and token. Send once per distinct eligible token. Turning push off or removing a server while connected unregisters that session before dropping credentials. If the phone is offline, keep a secure pending unregister and retry against the same server. Tell Julio if that server still has a registration. Revoking the phone’s session on the server stops future sends. APNs can still deliver an alert it already accepted.
- **Stale token.** Replace the token when iOS supplies a new one. On APNs `410` (`Unregistered` or `ExpiredToken`), clear only registrations for the token and environment that failed, and preserve any newer registration made after the send or the invalidation time Apple returned. The next valid registration can restore delivery. Surface `BadDeviceToken` and `DeviceTokenNotForTopic` as mismatches to check, and stop retries for that registration until it is refreshed or the configuration is fixed. Keep registrations on provider authentication or network failure. Use bounded retries for transient failures while the item is still current. [Apple response codes and retry guidance](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)

Put the sender in `apps/server/src/nuko/` as an Effect service, the server’s standard way to own dependencies and background work. Start it with the other server services. Keep the signing code in Nuko's server. Use Node crypto for ES256 and reuse the signed provider token for 45 minutes. Follow the relay's APNs request format. Use Node’s HTTP/2 client for a reusable encrypted connection to Apple. If a request hits its deadline, close that connection and retry once on a fresh connection. The relay injects its own HTTP client, and its current alert request fixes the push type to `alert` and the priority to `10`. Add support for background pushes in the direct sender. A fake transport is for tests. Production settings select one of Apple’s two fixed hosts. [Server startup](../../apps/server/src/serverRuntimeStartup.ts) · [Signer](../../apps/server/src/nuko/push/apnsJwt.ts) · [Relay APNs client](../../infra/relay/src/agentActivity/ApnsClient.ts) · [Apple HTTP/2 requirements](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)

### Server settings

Use the service’s existing literal `KEY=value` loader for `~/.nuko/service.env`. It requires a file owned by the service user with mode 600, so only that user can read and write it. Configure each sending server separately. These are proposed setting names. [Service loader](../../scripts/nuko/runtime.sh) · [Server launch](../../scripts/nuko/serve.sh)

| Setting                 | Value                                                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NUKO_APNS_KEY_PATH`    | Absolute path to the Apple `.p8` push signing key, outside the checkout, owned by the service user and mode 600                                                            |
| `NUKO_APNS_KEY_ID`      | Identifier shown for that push key in the Apple Developer account                                                                                                          |
| `NUKO_APNS_TEAM_ID`     | [Team ID from Apple Developer Membership Details](https://developer.apple.com/help/glossary/team-id). Confirm it there before using the supplied App ID seed as a team ID. |
| `NUKO_APNS_BUNDLE_ID`   | `com.nukonova.nuko`, the app’s bundle ID and the APNs topic for ordinary push                                                                                              |
| `NUKO_APNS_ENVIRONMENT` | `production` for the ad hoc build at `api.push.apple.com`, or `sandbox` for a development-signed build at `api.sandbox.push.apple.com`                                     |

Use a production APNs key scoped to the Nuko topic if available. Create a sandbox key only for a separate sandbox test. Julio can create and download the key in Apple Developer under Certificates, Identifiers & Profiles → Keys. Keep it separate from the App Store Connect API key used by `asc` and the certificate used by Xcode. An absent or invalid push configuration leaves direct pairing and the list usable. Diagnostics can name the missing setting or report a known APNs error code and request ID. Keep private keys, signing tokens, device tokens, payload bodies and request URLs out of logs and traces. The device token is in the APNs URL. [Apple key setup](https://developer.apple.com/help/account/keys/create-a-private-key/) · [APNs key scope](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) · [Relay client tracing](../../infra/relay/src/agentActivity/ApnsClient.ts)

## Decide what reaches the phone

Use P8’s existing `nukoNotifyDecision` on the server for each new item that can enter **Needs you**, the mobile list of items waiting on Julio. Classify bot messages, questions, approvals, routine approvals and failed nights the same way the list does. Extract the shared parts of the existing relay rules and list classification. Pass in when a worker’s approval becomes Julio’s so the bot gets its chance to answer first. Observe activity and routine changes on the server independently of the relay connection. Key sends by the item ID, device token and delivery kind so repeated updates do not raise the same alert. Start with new events and requests as they become Julio’s. Let normal sync catch up on earlier items and failed sends. Recheck the item and quiet hours before sending an attempt. [P8](SPEC.md#p8-what-notifies-julio-per-bot) · [Decision function](../../packages/contracts/src/nuko/notifications.ts) · [Relay rules](../../apps/server/src/nuko/notifications/relay.ts) · [List rules](../../packages/client-runtime/src/nuko/botChain.ts) · [Mobile list](../../apps/mobile/src/features/nuko/NukoHomeBots.tsx)

| Decision | What the server does                                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notify` | Keep the item in the list and send an APNs alert. Use the bot’s name and one short line, such as “Needs an approval.”                                                      |
| `list`   | Keep the item in the list and send a background refresh signal. Use APNs push type `background`, priority `5` and `aps.content-available: 1`. Omit alert, sound and badge. |
| `off`    | Send nothing. P8 keeps items awaiting Julio’s answer at least at list level once they reach him.                                                                           |

Quiet hours use the bot’s saved time zone, including ranges that cross midnight. They turn `notify` into `list` at send time, except for a failed night or a message the bot flagged urgent while its urgent alerts are on. Set a short expiry for alerts, capped at the next start of quiet hours unless the alert breaks through them. APNs honors expiry on a best-effort basis, so an alert already handed to Apple can arrive later. Coalesce background refresh signals per server. The app enables the Remote notifications background mode and registers a notification task at startup with Expo TaskManager. When iOS runs it, refresh the saved server’s list with its paired credentials. iOS may delay or drop background pushes. The app refreshes from the server on open and reconnect, including when the tailnet was unreachable in the background. [Quiet-hours code](../../packages/contracts/src/nuko/notifications.ts) · [APNs request headers](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) · [Apple background delivery](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app) · [Expo background notification tasks](https://docs.expo.dev/versions/v58.0.0/sdk/notifications/#headless-background-notifications)

The mobile credential store uses Expo SecureStore’s default, which requires an unlocked phone. Keep that protection. If the task runs while the phone is locked and cannot get the credential, refresh on next open. The silent push needs only the environment ID. [Mobile secure storage](../../apps/mobile/src/persistence/mobile-secure-storage.ts) · [Expo SecureStore options](https://docs.expo.dev/versions/v58.0.0/sdk/securestore/#securestoreoptions)

A tap on a message or failed-night alert opens the bot’s chat. A tap on a question, approval or routine opens the matching Needs you row. If the item has resolved, open its chat and show that it is no longer waiting. Reuse the mobile app’s notification response handling for foreground and cold-start taps. Resolve IDs against the app’s saved environments and construct the route locally. Carry only routing IDs and the short line in the payload. [Current tap handling](../../apps/mobile/src/features/agent-awareness/notificationNavigation.ts) · [Thread route validation](../../apps/mobile/src/features/agent-awareness/notificationPayload.ts)

For a live approval that offers Yes and No, register an iOS notification category, a named set of actions, with those buttons. Require device unlock and open the app to handle the answer. The payload identifies the environment, bot, requesting thread and exact request ID. Look up that request on the paired server, check it is still pending and that the chosen response is offered, then send `accept` or `decline` through the existing approval command under `orchestration:operate`. The server must check the exact request again when applying the answer. An old alert cannot answer a replacement request. If the request already has an answer or the phone cannot reach that server, show the result in the app. Never queue an approval for later delivery. Approvals with other choices and routine changes without the existing Yes and No contract open their item for review. [Current mobile approval buttons](../../apps/mobile/src/features/nuko/NukoHomeBots.tsx) · [Approval command](../../packages/client-runtime/src/operations/commands.ts) · [Server checks](../../apps/server/src/orchestration-v2/Orchestrator.ts#L11874) · [Expo notification actions](https://docs.expo.dev/versions/v58.0.0/sdk/notifications/#setnotificationcategoryasyncidentifier-actions-options)

## One app ID for the first build

Julio has registered `com.nukonova.nuko` with Push Notifications enabled. The supplied App ID seed is `8NTMP8848J`. The first build needs one application target with the `aps-environment` entitlement, Apple’s signed permission for push. It also needs `remote-notification` in `UIBackgroundModes` for silent refresh. Use the production app variant for the bundle ID. The personal-team option removes the push entitlement, so use a separate build option on Julio’s paid team. [P6](SPEC.md#p6-the-iphone-app-and-its-notifications-with-no-hosted-relay) · [App variants](../../apps/mobile/src/features/nuko/appVariant.ts) · [Personal-team plugin](../../apps/mobile/plugins/withoutIosPersonalTeamCapabilities.cjs) · [Apple push entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/aps-environment)

| Feature                        | What it would need                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Notification service extension | `NukoNotificationService`, bundle ID `com.nukonova.nuko.notifications`, its own signed target and profile, added when the build sets `NUKO_IOS_BOT_AVATARS=1`. Each alert carries `mutable-content: 1`, a `thread-id` naming the Bot so iOS groups alerts by Bot, and a `sender` with the Bot's thread ID, name and avatar shape and color. The extension draws that avatar from shape layers bundled with it (`sync:bot-notification-avatars` renders them), donates an incoming `INSendMessageIntent` and shows the alert as a communication notification: the Bot's avatar large, the app icon as a small badge. It shows the alert unchanged when it cannot read the sender, draw the avatar or donate. The app target needs the Communication Notifications capability and `INSendMessageIntent` in `NSUserActivityTypes`. No App Group. [Extension](../../apps/mobile/plugins/nuko-bot-notifications/NotificationService.swift) · [Apple communication notifications](https://developer.apple.com/documentation/usernotifications/implementing-communication-notifications) |
| Live Activities and widgets    | Live Activities are the changing cards shown on the Lock Screen or Dynamic Island. The current Expo widgets plugin setup gives both features one WidgetKit extension target, `com.nukonova.nuko.widgets`, and uses `group.com.nukonova.nuko` for shared app and extension data. The app declares Live Activity support and opts into frequent updates. A remote Live Activity uses a separate ActivityKit token and the app topic with `.push-type.liveactivity` appended. That topic is not another App ID. The widget target needs its own profile and the group entitlement on both targets. [Widget config](../../apps/mobile/app.config.ts#L72) · [Live Activity code](../../apps/mobile/src/features/agent-awareness/agentLiveActivity.ios.ts) · [Relay topic](../../infra/relay/src/agentActivity/ApnsClient.ts) · [Apple Live Activities](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities) · [Expo widgets config](https://docs.expo.dev/versions/v58.0.0/sdk/widgets/)                                                   |
| Share extension                | The current config creates `com.nukonova.nuko.sharing` and uses the same App Group. It needs its own profile. [Share plugin config](../../apps/mobile/app.config.ts#L151)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Omit the widget and share extensions, Live Activity and widget features, and their app-group entitlements in the ad hoc build. The notification service extension is the exception: the ad hoc build adds it when `NUKO_IOS_BOT_AVATARS=1`. Disable the Clerk Apple Sign In setting and omit unconfigured associated domains. Keep the app’s own keychain access for paired credentials. Android and hosted Connect keep their existing build paths. [App config and plugin selection](../../apps/mobile/app.config.ts)

## Build and install on registered iPhones

The local ad hoc build uses one app target, plus the notification service extension when `NUKO_IOS_BOT_AVATARS=1`, and enables background push. Prebuild configures manual signing on each target’s Release build; the extension takes its own profile through `build-ios.sh --extension-profile`. [Build script](../../scripts/nuko/build-ios.sh) · [App config](../../apps/mobile/app.config.ts)

Expo prebuild generates the iOS project. EAS is Expo’s hosted build and update service. The current build profiles use EAS environments, channels and remote versioning, and the app config accepts an Expo owner, EAS project ID and hosted update URL. Nuko leaves those unset. Use local Expo packages, CocoaPods and Xcode. Use a clean checkout with no root `.env` or `.env.local` supplying cloud settings, and a shell with no inherited Clerk, relay, Expo owner, EAS project or updates settings. This keeps over-the-air updates disabled and builds the JavaScript into the signed app. No Expo login, EAS build, push upload or EAS-managed credentials are needed. [EAS profiles](../../apps/mobile/eas.json) · [Expo config](../../apps/mobile/app.config.ts) · [Environment lookup](../../scripts/lib/public-config.ts) · [Expo local native builds](https://docs.expo.dev/guides/local-app-development/)

### Get the signing assets

Use Julio’s Apple team in `asc`, the App Store Connect CLI. If no local profile exists, configure one with an App Store Connect team API key:

```sh
asc auth login --name nuko --key-id "$ASC_KEY_ID" --issuer-id "$ASC_ISSUER_ID" \
  --private-key "$ASC_API_KEY_PATH"
export ASC_PROFILE=nuko

asc bundle-ids list --identifier com.nukonova.nuko --output json
asc devices list --platform IOS --status ENABLED --output json
asc certificates list --certificate-type DISTRIBUTION,IOS_DISTRIBUTION --output table
```

Use the bundle and device **resource IDs** from Apple’s responses. A device’s resource ID goes in the profile command. Its UDID, the device’s hardware identifier, goes in the register or install command. Register a phone only if it is missing:

```sh
asc devices register --name "$IPHONE_NAME" --udid "$IPHONE_UDID" --platform IOS
```

Set `BUNDLE_RESOURCE_ID` and `DEVICE_RESOURCE_IDS` (comma-separated) from Apple’s records. Use an existing Apple Distribution certificate if you have its private key and certificate file. Otherwise create them with these commands. They make a private key and a certificate signing request (CSR). Run them with tracing off. [Apple ad hoc profiles](https://developer.apple.com/help/account/provisioning-profiles/create-an-ad-hoc-provisioning-profile/)

```sh
umask 077
signing_dir="$(mktemp -d "${TMPDIR:-/tmp}/nuko-signing.XXXXXX")"

asc certificates create --certificate-type DISTRIBUTION --generate-csr \
  --key-out "$signing_dir/distribution.key" --csr-out "$signing_dir/distribution.csr" \
  > "$signing_dir/certificate.json"
CERT_ID="$(jaq -er '.data.id' "$signing_dir/certificate.json")"
jaq -er '.data.attributes.certificateContent' "$signing_dir/certificate.json" \
  | openssl base64 -d -A > "$signing_dir/distribution.cer"

export NUKO_IOS_DISTRIBUTION_KEY="$signing_dir/distribution.key"
export NUKO_IOS_DISTRIBUTION_CERTIFICATE="$signing_dir/distribution.cer"
```

Keep the private signing files outside the checkout. Create and download the ad hoc profile:

```sh
umask 077
build_dir="$(mktemp -d "${TMPDIR:-/tmp}/nuko-ios.XXXXXX")"
profile_name="Nuko Ad Hoc $(date -u +%Y%m%d%H%M%S)"

asc profiles create --name "$profile_name" --profile-type IOS_APP_ADHOC \
  --bundle "$BUNDLE_RESOURCE_ID" --certificate "$CERT_ID" --device "$DEVICE_RESOURCE_IDS" \
  > "$build_dir/profile.json"
profile_id="$(jaq -er '.data.id' "$build_dir/profile.json")"
asc profiles download --id "$profile_id" --output "$build_dir/Nuko.mobileprovision"
asc profiles inspect --path "$build_dir/Nuko.mobileprovision" --entitlements --output table
export NUKO_IOS_PROFILE_PATH="$build_dir/Nuko.mobileprovision"
```

Check the profile’s app ID, team, certificate, device list and production push entitlement before archiving. A provisioning profile is Apple’s signed record tying those pieces together. The push key stays on the server.

### Generate, archive and export on the Mac

An IPA is the packaged iPhone app. Run the build from the repository root with the existing production profile, distribution private key and matching certificate:

```sh
export PATH="$HOME/.local/share/vite-plus/bin:$PATH"
mise exec node@26.13.1 -- vp install --frozen-lockfile
scripts/nuko/build-ios.sh \
  --profile "$NUKO_IOS_PROFILE_PATH" \
  --identity "$NUKO_IOS_DISTRIBUTION_KEY" \
  --certificate "$NUKO_IOS_DISTRIBUTION_CERTIFICATE" \
  --output "$build_dir"
```

The script runs Expo prebuild and CocoaPods, then archives and exports with Xcode. It loads the distribution identity into a temporary keychain through `asc signing run`. Use `--prepare-only` to generate the Xcode project and list its schemes before signing assets are available. Start from a checkout without a generated iOS project.

The script prints the IPA path and an install command for each device in the profile. Pass `--device "$IPHONE_UDID"` to print only that iPhone’s command. Connect the phone and pair it with Xcode’s Device Hub. The install command uses the signed app unpacked from the IPA. Device Hub or Apple Configurator can also install the IPA. [Apple registered-device distribution](https://developer.apple.com/documentation/xcode/distributing-your-app-to-registered-devices)

## Updates through TestFlight

The ad hoc build updates only over a cable. TestFlight, Apple’s beta distribution service, delivers new builds over the internet instead. A job on the Mac uploads each new version of `main`, and the TestFlight app on the iPhone installs it. [Publisher](../../scripts/nuko/README.md#nightly-iphone-builds-through-testflight) · [Apple TestFlight overview](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview)

Julio is the only tester, through internal testing: testers must be users of the App Store Connect team, up to 100 of them. Internal builds go to testers without App Review, and nothing is submitted to the App Store. [Apple on internal testers](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers)

What the Apple account holds for it:

| Item                     | Value                                                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App Store Connect app    | `Nuko Nova`, app ID `6840545585`, bundle ID `com.nukonova.nuko`. App Store names are unique across all developers and `Nuko` was taken. The iPhone still shows the app as Nuko. |
| Internal group           | `Julio`, with access to all builds                                                                                                                                              |
| App Store profile        | `Nuko App Store`, an `IOS_APP_STORE` profile for the same Apple Distribution certificate as the ad hoc profile, with production push                                            |
| Export compliance answer | The app declares `ITSAppUsesNonExemptEncryption` as false: it uses only the operating system’s encryption, such as HTTPS. Change it if the app adds its own encryption.         |

Apple’s rules the publisher follows:

- **Build numbers.** Each upload needs a new `CFBundleVersion`. The publisher asks App Store Connect for the next free number, counting uploads still processing, and passes it to `build-ios.sh --build-number`. The version shown to Julio stays the app’s marketing version. [CFBundleVersion](https://developer.apple.com/documentation/bundleresources/information-property-list/cfbundleversion)
- **Processing.** Apple processes each upload before testers can install it. The publisher waits for that and fails the run if the build ends in any state but valid. [Build statuses](https://developer.apple.com/help/app-store-connect/reference/app-uploads/app-build-statuses)
- **Expiry.** A tester can install a build for 90 days. When `main` has not moved for 60 days, the publisher uploads the same commit again.

`build-ios.sh` exports for TestFlight when given the App Store profile, because that profile lists no devices. The same script and app configuration produce the ad hoc build, so the TestFlight app keeps the production push entitlement and the paired servers keep sending to it.

### Bot avatars in alerts

Alerts show each Bot's avatar only in a build made with `NUKO_IOS_BOT_AVATARS=1`. Before turning it on:

1. Enable Communication Notifications on the App ID `com.nukonova.nuko`. The App Store Connect API cannot set it, so use the Developer Portal or `asc web bundle-ids capabilities enable`, as for Time Sensitive Notifications.
2. Register the App ID `com.nukonova.nuko.notifications` for the extension. It needs no capabilities.
3. Regenerate the app's profiles, because the capability invalidates them, and create profiles of the same kinds for the extension's App ID with the same Apple Distribution certificate.
4. Set `NUKO_IOS_BOT_AVATARS=1` and `NUKO_IOS_APP_STORE_EXTENSION_PROFILE` in the publisher configuration. An ad hoc build passes the extension's ad hoc profile with `--extension-profile`.

Communication notifications reach the phone past Scheduled Summary by default, so with the flag a Bot's ordinary messages arrive when sent even when the phone summarizes Nuko. Without the flag the build stays one app target. Servers send the extra alert fields either way, and an app without the extension ignores them.

### Moving the iPhone from the ad hoc build

Install TestFlight from the App Store and accept the invitation from App Store Connect, in email or in TestFlight itself. Installing Nuko from TestFlight replaces the ad hoc copy as an update, because both builds have the same bundle ID and team. iOS keeps the app’s data and its keychain items, so the paired servers stay paired. Both builds use production push. Apple can issue a new device token when the app changes, and the app sends the current token to each paired server whenever it returns to the foreground, so open Nuko once after installing. From then on TestFlight installs new builds automatically if its automatic updates setting is on. To return to the ad hoc build, install it over the cable as before.

## Implementation pull requests

| Pull request                                  | Verification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server sender and registration                | Use a fake APNs HTTP/2 endpoint and a throwaway Nuko database. Check signing and token reuse, alert and background requests, P8 and quiet hours, session permission and revocation, token rotation and stale-response races, and two phones on one server. Check retry behavior and secret handling.                                                                                                                                                                                                                                                                                                                                           |
| iPhone registration and notification handling | Use the iOS Simulator with a throwaway server and injected payloads to check pairing, refresh, taps on a running or cold app, and Yes and No against the exact approval. Test a stale request, an offline server and two paired servers. Injection proves the app’s handling of that payload. Supported simulator setups can also receive real sandbox pushes. Use a physical registered iPhone to prove production APNs registration and delivery, Lock Screen actions and background refresh with the signed ad hoc build. [Apple’s simulator support](https://developer.apple.com/documentation/xcode-release-notes/xcode-14-release-notes) |
| Build script                                  | Generate the one-target iOS project, archive, export and inspect the signed IPA and embedded profile. Print the path and the command to install it. Julio supplies the signing assets and installs on a registered iPhone for the first production push check.                                                                                                                                                                                                                                                                                                                                                                                 |

Keep the first cut to direct iPhone alerts, silent refresh and exact approval actions. Leave Live Activities, widgets, share extension and Android direct push for later.
