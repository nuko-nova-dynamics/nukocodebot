export const rebrandRules = {
  replacements: [
    [/\bT3\s+Code\b/g, "Nuko"],
    [/\bT3\s+Connect\b/g, "Nuko Connect"],
  ],
  sourceRoots: [
    "apps/desktop/src/",
    "apps/mobile/src/",
    "apps/web/src/",
    "apps/server/src/cli/",
    "packages/client-runtime/src/",
  ],
  sourceFiles: [
    "apps/desktop/gnome-extension/captureService.js",
    "apps/desktop/gnome-extension/captureService.test.js",
    "apps/web/index.html",
    "apps/web/public/manifest.webmanifest",
    "apps/web/vite.config.ts",
    "apps/server/src/auth/McpOAuth.ts",
    "apps/server/src/binCli.ts",
    "apps/server/src/binCli.test.ts",
    "apps/server/src/cliAuthFormat.ts",
    "apps/server/src/cloud/cliAuthHtml.ts",
    "apps/server/src/cloud/bootService.ts",
    "apps/server/src/cloud/bootService.test.ts",
    "apps/server/src/cloud/CloudLink.ts",
    "apps/server/src/cloud/CloudLink.test.ts",
    "apps/server/src/cloud/ConnectReachability.ts",
    "apps/server/src/cloud/ConnectReachability.test.ts",
    "apps/server/src/cloud/selfUpdate.ts",
    "apps/server/src/cloud/selfUpdate.test.ts",
    "apps/server/src/desktopUpdate/DesktopAppUpdate.ts",
    "apps/server/src/device/DeviceService.test.ts",
    "apps/server/src/device/DeviceToolchain.ts",
    "apps/server/src/device/SshDeviceHost.ts",
    "apps/server/src/mcp/McpHttpServer.ts",
    "apps/server/src/orchestration-v2/UserFacingErrors.ts",
    "apps/server/src/persistence/DatabaseMaintenance.ts",
    "apps/server/src/policy/managedLimits.ts",
    "apps/server/src/policy/policyTemplates.ts",
    "apps/server/src/pullRequest/PullRequestService.test.ts",
    "apps/server/src/speech/http.ts",
    "packages/contracts/src/browserImport.ts",
    "packages/contracts/src/device.ts",
    "packages/contracts/src/guestShare.ts",
    "packages/contracts/src/managedPolicy.ts",
    "packages/contracts/src/preview.ts",
    "packages/contracts/src/pullRequest.ts",
    "packages/shared/src/managedPolicyFile.ts",
    "packages/shared/src/managedPolicyFile.test.ts",
    "scripts/build-desktop-artifact.ts",
    "scripts/npm-launcher/t3.mjs",
  ],
  exceptions: {
    paths: [
      {
        match: /\/(?:nuko|fixtures|showcase|translations)\//,
        reason: "Fork code, sample data, and generated catalogs.",
      },
      {
        match:
          /\/(?:ScheduledTasksSettings\.tsx|SettingsScheduledTasksRouteScreen\.tsx|scheduledTasksSettings\.logic\.test\.ts)$/,
        reason: "Scheduled-task screens and their tests are owned by P3.",
      },
      {
        match:
          /\/(?:DesktopAppIdentity\.test|DesktopLegacyLocalStorage|DesktopCliShim(?:\.test)?|DesktopUserData(?:\.test)?|DesktopEarlyElectronStartup|DesktopEnvironment|DesktopStatePaths|DesktopConfig|ElectronProtocol|DesktopClerk)\.[cm]?tsx?$/,
        reason: "Install identities and official profiles used in isolation tests.",
      },
      {
        match:
          /\/(?:legalLinks|legal-document-url|hostedPairing|publicConfig|cliRelease|remote|promptLinks|threadLinks|providerAuthReturnUrl|codexAuthHandoff)\.[cm]?tsx?$/,
        reason: "Legal links, service defaults, and wire or legacy link parsing.",
      },
      {
        match: /apps\/server\/src\/cli\/(?:triage|install)\.ts$/,
        reason: "Upstream support and installer commands.",
      },
      {
        match: /\/developerInstructions\.ts$/i,
        reason: "Agent instructions are maintained with evals.",
      },
      {
        match: /\/ActiveWindow\.test\.ts$/,
        reason: "Samples of other applications' window titles.",
      },
    ],
    literals: [
      {
        match: /\b(?:official|upstream)\s+T3\s+(?:Code|Connect)\b/i,
        reason: "Explicit references to upstream.",
      },
      {
        match: /(?:[/\\]|file:)T3 Code\b|\bT3 Code(?: \([^)]+\))?\.(?:exe|app|AppImage)\b/i,
        reason: "Official path and executable fixtures.",
      },
      {
        match: /^(?:https?:|t3code(?:-[a-z]+)?:|t3-thread:|@t3tools\/|t3_[a-z_]+)\S/i,
        reason: "URLs, package names, and protocol or MCP identifiers.",
      },
      { match: /^\[(?:T3 Code|T3 Connect):/, reason: "Agent-facing message envelope." },
      { match: /\bT3 Code for GitHub\b/, reason: "The upstream GitHub App." },
      {
        match: /\bT3 Code\b.*\bto the T3 team\b/i,
        reason: "Descriptions of upstream's feedback service.",
      },
    ],
  },
} as const;
