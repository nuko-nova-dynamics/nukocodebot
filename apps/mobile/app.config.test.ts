import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        "APP_VARIANT",
        "NUKO_IOS_AD_HOC",
        "NUKO_IOS_BUILD_NUMBER",
        "NUKO_IOS_TIME_SENSITIVE",
        "NUKO_IOS_BOT_AVATARS",
        "NUKO_APPLE_TEAM_ID",
        "NUKO_IOS_SIGNING_IDENTITY",
        "NUKO_IOS_EXTENSION_PROFILE_UUID",
        "NUKO_EXPO_OWNER",
        "NUKO_EAS_PROJECT_ID",
        "T3CODE_RELAY_URL",
      ]
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

it("builds production Nuko with push and one app when local ad hoc distribution is selected", async () => {
  vi.stubEnv("NUKO_IOS_AD_HOC", "1");
  vi.stubEnv("NUKO_EXPO_OWNER", "example-owner");
  vi.stubEnv("NUKO_EAS_PROJECT_ID", "example-project");
  vi.stubEnv("T3CODE_RELAY_URL", "https://relay.example.test");
  const config = await loadConfig("production");

  expect(config.ios?.bundleIdentifier).toBe("com.nukonova.nuko");
  expect(config.ios?.icon).toBe("../../assets/nuko/ios.png");
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas.projectId).toBeUndefined();
  expect(config.extra?.relay.url).toBeNull();
  expect(config.updates).toEqual({ enabled: false });
  expect(config.plugins).toContainEqual([
    "expo-notifications",
    expect.objectContaining({ mode: "production", enableBackgroundRemoteNotifications: true }),
  ]);
  const pluginNames = config.plugins?.map((plugin) =>
    typeof plugin === "string" ? plugin : plugin[0],
  );
  expect(pluginNames).not.toContain("expo-sharing");
  expect(pluginNames).not.toContain("expo-widgets");
  expect(pluginNames).not.toContain("@clerk/expo");
});

it("stamps the TestFlight build number and rejects one App Store Connect would refuse", async () => {
  vi.stubEnv("NUKO_IOS_AD_HOC", "1");
  vi.stubEnv("NUKO_IOS_BUILD_NUMBER", "42");
  expect((await loadConfig("production")).ios?.buildNumber).toBe("42");

  vi.stubEnv("NUKO_IOS_BUILD_NUMBER", "4.2");
  await expect(loadConfig("production")).rejects.toThrow(
    "NUKO_IOS_BUILD_NUMBER must be a positive integer.",
  );
});

it("adds the Time Sensitive entitlement only when the signed App ID has the capability", async () => {
  const timeSensitive = "com.apple.developer.usernotifications.time-sensitive";
  vi.stubEnv("NUKO_IOS_AD_HOC", "1");
  expect((await loadConfig("production")).ios?.entitlements?.[timeSensitive]).toBeUndefined();

  vi.stubEnv("NUKO_IOS_TIME_SENSITIVE", "1");
  const entitlements = (await loadConfig("production")).ios?.entitlements;
  expect(entitlements?.[timeSensitive]).toBe(true);
  expect(entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.nukonova.nuko",
  ]);
});

it("embeds the Bot avatar notification extension only when its App IDs are ready", async () => {
  const plugin = "./plugins/withNukoBotNotifications.cjs";
  const named = (config: Awaited<ReturnType<typeof loadConfig>>) =>
    config.plugins?.find((entry) => (typeof entry === "string" ? entry : entry[0]) === plugin);
  vi.stubEnv("NUKO_IOS_AD_HOC", "1");
  expect(named(await loadConfig("production"))).toBeUndefined();

  vi.stubEnv("NUKO_IOS_BOT_AVATARS", "1");
  vi.stubEnv("NUKO_APPLE_TEAM_ID", "ABCDE12345");
  vi.stubEnv("NUKO_IOS_SIGNING_IDENTITY", "0123456789ABCDEF0123456789ABCDEF01234567");
  vi.stubEnv("NUKO_IOS_EXTENSION_PROFILE_UUID", "66666666-7777-8888-9999-000000000000");
  expect(named(await loadConfig("production"))).toEqual([
    plugin,
    {
      signing: {
        team: "ABCDE12345",
        identity: "0123456789ABCDEF0123456789ABCDEF01234567",
        profile: "66666666-7777-8888-9999-000000000000",
      },
    },
  ]);

  vi.stubEnv("NUKO_IOS_AD_HOC", undefined);
  expect(named(await loadConfig("development"))).toBe(plugin);
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod", ""])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.nukonova.nuko"],
  ["development", "com.nukonova.nuko.dev"],
  ["preview", "com.nukonova.nuko.preview"],
  ["production", "com.nukonova.nuko"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.name).toBe("Nuko");
  expect(config.scheme).toBe(
    value === "development" ? "nuko-dev" : value === "preview" ? "nuko-preview" : "nuko",
  );
  expect(config.ios?.associatedDomains).toEqual([]);
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.android?.intentFilters).toBeUndefined();
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
});
