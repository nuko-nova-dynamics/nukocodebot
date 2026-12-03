"use strict";
// nuko: a Bot's alert arrives as a message from that Bot, with its avatar (Communication Notifications).

const fs = require("fs");
const path = require("path");
const {
  withDangerousMod,
  withEntitlementsPlist,
  withInfoPlist,
  withXcodeProject,
} = require("expo/config-plugins");

const TARGET_NAME = "NukoNotificationService";
const INFO_PLIST = `${TARGET_NAME}-Info.plist`;
const SOURCE = "NotificationService.swift";
const SOURCE_DIRECTORY = path.join(__dirname, "nuko-bot-notifications");
const AVATARS_DIRECTORY = path.join(SOURCE_DIRECTORY, "avatars");
const COMMUNICATION = "com.apple.developer.usernotifications.communication";
const MESSAGE_INTENT = "INSendMessageIntent";

const avatarFiles = () =>
  fs
    .readdirSync(AVATARS_DIRECTORY)
    .filter((file) => file.endsWith(".png"))
    .sort();

const plistString = (value) =>
  String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// The extension's version must match the app's, or App Store Connect refuses the upload.
const infoPlist = (version, buildNumber) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>$(DEVELOPMENT_LANGUAGE)</string>
  <key>CFBundleDisplayName</key>
  <string>${TARGET_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>$(EXECUTABLE_NAME)</string>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$(PRODUCT_NAME)</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>${plistString(version)}</string>
  <key>CFBundleVersion</key>
  <string>${plistString(buildNumber)}</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key>
    <string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>
  <key>NSUserActivityTypes</key>
  <array>
    <string>${MESSAGE_INTENT}</string>
  </array>
</dict>
</plist>
`;

function withExtensionFiles(config) {
  return withDangerousMod(config, [
    "ios",
    (modConfig) => {
      const directory = path.join(modConfig.modRequest.platformProjectRoot, TARGET_NAME);
      fs.rmSync(directory, { recursive: true, force: true });
      fs.mkdirSync(directory, { recursive: true });
      fs.copyFileSync(path.join(SOURCE_DIRECTORY, SOURCE), path.join(directory, SOURCE));
      for (const file of avatarFiles()) {
        fs.copyFileSync(path.join(AVATARS_DIRECTORY, file), path.join(directory, file));
      }
      fs.writeFileSync(
        path.join(directory, INFO_PLIST),
        infoPlist(
          modConfig.ios?.version ?? modConfig.version ?? "1.0.0",
          modConfig.ios?.buildNumber ?? "1",
        ),
      );
      return modConfig;
    },
  ]);
}

const unquote = (value) => (typeof value === "string" ? value.replaceAll('"', "") : value);

function entries(section) {
  return Object.entries(section ?? {}).filter(([key]) => !key.endsWith("_comment"));
}

function withExtensionTarget(config, { bundleIdentifier, signing }) {
  return withXcodeProject(config, (modConfig) => {
    const project = modConfig.modResults;
    const objects = project.hash.project.objects;
    if (entries(objects.PBXNativeTarget).some(([, target]) => unquote(target.name) === TARGET_NAME))
      return modConfig;

    const app = project.getFirstTarget();
    const appConfigurations = objects.XCConfigurationList[
      app.firstTarget.buildConfigurationList
    ].buildConfigurations.map(({ value }) => objects.XCBuildConfiguration[value]);
    const deploymentTarget =
      appConfigurations.find((entry) => entry.buildSettings.IPHONEOS_DEPLOYMENT_TARGET)
        ?.buildSettings.IPHONEOS_DEPLOYMENT_TARGET ?? "18.0";

    const target = project.addTarget(TARGET_NAME, "app_extension", TARGET_NAME, bundleIdentifier);
    const avatars = avatarFiles();
    const group = project.addPbxGroup([SOURCE, INFO_PLIST, ...avatars], TARGET_NAME, TARGET_NAME);
    const mainGroup = project.getFirstProject().firstProject.mainGroup;
    project.addToPbxGroup(group.uuid, mainGroup);
    project.addBuildPhase([SOURCE], "PBXSourcesBuildPhase", "Sources", target.uuid);
    project.addBuildPhase(avatars, "PBXResourcesBuildPhase", "Resources", target.uuid);
    project.addBuildPhase([], "PBXFrameworksBuildPhase", "Frameworks", target.uuid);
    // The app embeds the extension, so Xcode must build it first. The library skips the
    // dependency when the project has no dependency sections yet, as Expo's template does not.
    objects.PBXTargetDependency ??= {};
    objects.PBXContainerItemProxy ??= {};
    project.addTargetDependency(app.uuid, [target.uuid]);
    for (const [, file] of entries(objects.PBXFileReference)) {
      if (avatars.includes(unquote(file.path))) file.lastKnownFileType = "image.png";
    }

    const configurations = objects.XCConfigurationList[
      target.pbxNativeTarget.buildConfigurationList
    ].buildConfigurations.map(({ value }) => objects.XCBuildConfiguration[value]);
    for (const configuration of configurations) {
      Object.assign(configuration.buildSettings, {
        CODE_SIGN_STYLE: "Automatic",
        IPHONEOS_DEPLOYMENT_TARGET: deploymentTarget,
        SDKROOT: "iphoneos",
        SWIFT_VERSION: "5.0",
        TARGETED_DEVICE_FAMILY: '"1,2"',
        GENERATE_INFOPLIST_FILE: "NO",
        ...(modConfig.ios?.appleTeamId ? { DEVELOPMENT_TEAM: modConfig.ios.appleTeamId } : {}),
      });
      const name = unquote(configuration.name);
      if (name === "Release" && signing?.team) {
        Object.assign(configuration.buildSettings, {
          CODE_SIGN_STYLE: "Manual",
          DEVELOPMENT_TEAM: signing.team,
          CODE_SIGN_IDENTITY: signing.identity,
          PROVISIONING_PROFILE_SPECIFIER: signing.profile,
        });
      }
    }
    return modConfig;
  });
}

/**
 * Adds the notification service extension and the Communication Notifications capability. The
 * App ID needs that capability and the extension its own App ID and profile, so the build adds
 * them only when asked (NUKO_IOS_BOT_AVATARS=1).
 */
module.exports = function withNukoBotNotifications(config, options = {}) {
  const bundleIdentifier =
    options.bundleIdentifier ?? `${config.ios?.bundleIdentifier}.notifications`;
  if (options.signing?.team) {
    const { team, identity, profile } = options.signing;
    if (
      !/^[A-Z0-9]{10}$/.test(team) ||
      !/^[A-F0-9]{40}$/i.test(identity ?? "") ||
      !/^[A-F0-9-]{36}$/i.test(profile ?? "")
    ) {
      throw new Error(
        "The Nuko notification extension needs a team ID, identity fingerprint and profile UUID.",
      );
    }
  }
  config = withEntitlementsPlist(config, (modConfig) => {
    modConfig.modResults[COMMUNICATION] = true;
    return modConfig;
  });
  config = withInfoPlist(config, (modConfig) => {
    const types = modConfig.modResults.NSUserActivityTypes ?? [];
    if (!types.includes(MESSAGE_INTENT)) {
      modConfig.modResults.NSUserActivityTypes = [...types, MESSAGE_INTENT];
    }
    return modConfig;
  });
  config = withExtensionFiles(config);
  return withExtensionTarget(config, { bundleIdentifier, signing: options.signing });
};
