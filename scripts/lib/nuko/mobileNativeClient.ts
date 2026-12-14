import { NUKO_DEVELOPMENT_SCHEME, NUKO_NAME } from "@t3tools/shared/nuko/identity";

export const iosDevelopmentProject = {
  workspace: `${NUKO_NAME}.xcworkspace`,
  scheme: NUKO_NAME,
  product: `${NUKO_NAME}.app`,
} as const;

export function developmentClientMetroUrl(metro: string): string {
  const url = encodeURIComponent(metro);
  return `${NUKO_DEVELOPMENT_SCHEME}://expo-development-client/?url=${url}&disableOnboarding=1&disableFab=1&disableAutoLaunch=1`;
}
