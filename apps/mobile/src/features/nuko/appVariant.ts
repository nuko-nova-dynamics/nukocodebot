import {
  NUKO_APP_ID,
  NUKO_DEVELOPMENT_SCHEME,
  NUKO_NAME,
  NUKO_PREVIEW_SCHEME,
  NUKO_SCHEME,
} from "../../../../../packages/shared/src/nuko/identity.ts";

const assets = {
  appIcon: "../../assets/nuko/icon.png",
  iosIcon: "../../assets/nuko/ios.png",
  splashIcon: "../../assets/nuko/icon.png",
  androidAdaptiveForeground: "../../assets/nuko/android-mark.png",
  androidAdaptiveBackgroundColor: "#171923",
  androidSplashIcon: "../../assets/nuko/android-mark.png",
  androidMonochromeIcon: "../../assets/nuko/android-mark.png",
  androidNotificationIcon: "../../assets/nuko/notification.png",
  androidNotificationColor: "#171923",
} as const;

const production = {
  appName: NUKO_NAME,
  scheme: NUKO_SCHEME,
  iosBundleIdentifier: NUKO_APP_ID,
  androidPackage: NUKO_APP_ID,
  assets,
} as const;

export const nukoMobileVariants = {
  production,
  development: {
    ...production,
    scheme: NUKO_DEVELOPMENT_SCHEME,
    iosBundleIdentifier: `${NUKO_APP_ID}.dev`,
    androidPackage: `${NUKO_APP_ID}.dev`,
  },
  preview: {
    ...production,
    scheme: NUKO_PREVIEW_SCHEME,
    iosBundleIdentifier: `${NUKO_APP_ID}.preview`,
    androidPackage: `${NUKO_APP_ID}.preview`,
  },
} as const;
