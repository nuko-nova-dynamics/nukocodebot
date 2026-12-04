"use strict";

const { withXcodeProject } = require("expo/config-plugins");

module.exports = function withIosAdHocSigning(config, { team, identity, profile }) {
  return withXcodeProject(config, (ios) => {
    const objects = ios.modResults.hash.project.objects;
    const targets = Object.entries(objects.PBXNativeTarget).flatMap(([key, target]) =>
      key.endsWith("_comment") ? [] : [target],
    );
    const apps = targets.filter(
      ({ productType }) => productType.replaceAll('"', "") === "com.apple.product-type.application",
    );
    // withNukoBotNotifications signs its own extension.
    const others = targets.filter(
      ({ name }) =>
        !apps.some((app) => app.name === name) &&
        name.replaceAll('"', "") !== "NukoNotificationService",
    );
    const [target] = apps;
    if (apps.length !== 1 || others.length > 0) {
      throw new Error("Nuko ad hoc prebuild must generate one iOS app target.");
    }
    if (!team && !identity && !profile) return ios;
    if (
      !/^[A-Z0-9]{10}$/.test(team) ||
      !/^[A-F0-9]{40}$/i.test(identity) ||
      !/^[A-F0-9-]{36}$/i.test(profile)
    ) {
      throw new Error(
        "Nuko ad hoc signing needs a team ID, identity fingerprint and profile UUID.",
      );
    }
    const buildList = objects.XCConfigurationList[target.buildConfigurationList];
    const release = buildList.buildConfigurations
      .map(({ value }) => objects.XCBuildConfiguration[value])
      .find(({ name }) => name === "Release" || name === '"Release"');
    if (!release) throw new Error("The Nuko app has no Release build configuration.");

    Object.assign(release.buildSettings, {
      CODE_SIGN_STYLE: "Manual",
      DEVELOPMENT_TEAM: team,
      CODE_SIGN_IDENTITY: identity,
      PROVISIONING_PROFILE_SPECIFIER: profile,
    });
    return ios;
  });
};
