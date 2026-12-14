import { sign, type SignOptions } from "@electron/osx-sign";

export default async function signNuko(options: SignOptions): Promise<void> {
  if (!options.identity) throw new Error("The Nuko Developer ID was unavailable to the signer.");

  const appName = options.app.slice(options.app.lastIndexOf("/") + 1, -".app".length);
  const helperPrefix = `${options.app}/Contents/Frameworks/${appName} Helper`;
  await sign({
    ...options,
    ignore: () => false,
    preEmbedProvisioningProfile: false,
    preAutoEntitlements: false,
    batchCodesignCalls: true,
    optionsForFile: (file) => ({
      hardenedRuntime: true,
      entitlements:
        file === options.app || (file.startsWith(helperPrefix) && file.endsWith(".app"))
          ? `${import.meta.dirname}/electron-entitlements.plist`
          : `${import.meta.dirname}/no-entitlements.plist`,
    }),
  });
}
