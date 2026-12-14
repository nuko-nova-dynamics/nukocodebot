import * as NodeURL from "node:url";
import type { ExpoConfig } from "expo/config";

type Environment = Readonly<Record<string, string | undefined>>;

export function nukoIosAdHocConfig(config: ExpoConfig, env: Environment): ExpoConfig {
  if (env.NUKO_IOS_AD_HOC !== "1") return config;
  if (env.APP_VARIANT !== "production" || env.T3CODE_IOS_PERSONAL_TEAM === "1") {
    throw new Error("The Nuko ad hoc build needs APP_VARIANT=production and a paid Apple team.");
  }
  const { owner: _owner, ...app } = config;
  const omittedPlugins = new Set([
    "expo-sharing",
    "./plugins/withShareExtensionDisplayName.cjs",
    "expo-widgets",
    "./plugins/withWidgetLogoAsset.cjs",
    "@clerk/expo",
  ]);
  const plugins = (config.plugins ?? []).flatMap<NonNullable<ExpoConfig["plugins"]>[number]>(
    (plugin) => {
      const name = typeof plugin === "string" ? plugin : plugin[0];
      if (name !== undefined && omittedPlugins.has(name)) return [];
      if (name === "./plugins/withNukoBotNotifications.cjs") {
        return [
          [
            name,
            {
              signing: {
                team: env.NUKO_APPLE_TEAM_ID,
                identity: env.NUKO_IOS_SIGNING_IDENTITY,
                profile: env.NUKO_IOS_EXTENSION_PROFILE_UUID,
              },
            },
          ],
        ];
      }
      if (name !== "expo-notifications" || typeof plugin === "string") return [plugin];
      return [
        [name, { ...plugin[1], mode: "production", enableBackgroundRemoteNotifications: true }],
      ];
    },
  );
  const buildNumber = env.NUKO_IOS_BUILD_NUMBER;
  if (buildNumber !== undefined && !/^[1-9]\d{0,8}$/.test(buildNumber)) {
    throw new Error("NUKO_IOS_BUILD_NUMBER must be a positive integer.");
  }
  const extra = Object.fromEntries(
    Object.entries(config.extra ?? {}).filter(([key]) => !key.startsWith("EXPO_PUBLIC_CLERK_")),
  );
  return {
    ...app,
    ios: {
      ...config.ios,
      associatedDomains: undefined,
      ...(buildNumber ? { buildNumber } : {}),
      // Signing fails until the App ID has the Time Sensitive Notifications capability.
      ...(env.NUKO_IOS_TIME_SENSITIVE === "1"
        ? {
            entitlements: {
              ...config.ios?.entitlements,
              "com.apple.developer.usernotifications.time-sensitive": true,
            },
          }
        : {}),
    },
    updates: { enabled: false },
    plugins: [
      ...plugins,
      [
        NodeURL.fileURLToPath(new URL("./withIosAdHocSigning.cjs", import.meta.url)),
        {
          team: env.NUKO_APPLE_TEAM_ID,
          identity: env.NUKO_IOS_SIGNING_IDENTITY,
          profile: env.NUKO_IOS_PROFILE_UUID,
        },
      ],
    ],
    extra: {
      ...extra,
      nukoIosAdHoc: true,
      relay: { url: null },
      clerk: { publishableKey: null, jwtTemplate: null },
      observability: {},
      eas: { observe: { endpointUrl: "https://observe.invalid" } },
    },
  };
}
