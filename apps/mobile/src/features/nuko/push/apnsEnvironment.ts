/**
 * expo-application reads `aps-environment` from embedded.mobileprovision, which TestFlight and
 * App Store builds do not ship, so it reports null there. Apple signs those builds for production APNs.
 */
export function apnsEnvironment(
  entitlement: "development" | "production" | null,
  appStoreBuild: boolean,
): "sandbox" | "production" | null {
  if (entitlement === "development") return "sandbox";
  if (entitlement === "production") return "production";
  return appStoreBuild ? "production" : null;
}
