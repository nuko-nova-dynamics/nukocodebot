import {
  settingsSecretLiteral,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

/**
 * nuko: the server of a tool-free run loads no external plugin, no Claude Code prompt or skill, no
 * external skill and no project config.
 */
const OPENCODE_TOOL_FREE_ENVIRONMENT = {
  OPENCODE_PURE: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
} as const;

/** nuko: variables that would add config, tools or rules to a tool-free run's server. */
const OPENCODE_TOOL_FREE_DROPPED_VARIABLES = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_PERMISSION",
] as const;

/** nuko: the agent a tool-free run prompts with; its rules deny every tool but `read`. */
export const OPENCODE_TOOL_FREE_AGENT = "nuko-tool-free";
const OPENCODE_TOOL_FREE_CONFIG_PERMISSION = { "*": "deny", read: "allow" } as const;

/** nuko: a fixed title, so OpenCode never sends a tool-free prompt to a title model. */
export const OPENCODE_TOOL_FREE_SESSION_TITLE = "Nuko tool-free run";

/**
 * nuko: an OpenCode 2.x tool-free session's whole ruleset. Session rules follow the agent's and
 * the last match wins, so every action is denied, and OpenCode leaves a wholly denied action's
 * tool out of the session's tools: built-in, MCP and plugin tools, subagents and Code Mode's
 * `execute` alike. Managed policies can only deny more.
 */
export const OPENCODE2_TOOL_FREE_RULES = [{ action: "*", resource: "*", effect: "deny" }] as const;

/**
 * nuko: the whole config of a tool-free run's server, which reads no config folder of the user's.
 * Only the model settings of the user's effective config carry over, so its providers still
 * resolve; its MCP servers, plugins, agents, commands, skills, instructions and tools do not.
 */
export function openCodeToolFreeConfigContent(userConfig: {
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly enabled_providers?: unknown;
  readonly disabled_providers?: unknown;
}): string {
  const permission = OPENCODE_TOOL_FREE_CONFIG_PERMISSION;
  return JSON.stringify({
    ...(userConfig.provider === undefined ? {} : { provider: userConfig.provider }),
    ...(typeof userConfig.model === "string" ? { model: userConfig.model } : {}),
    // A provider the owner turned off stays off.
    ...(Array.isArray(userConfig.enabled_providers)
      ? { enabled_providers: userConfig.enabled_providers }
      : {}),
    ...(Array.isArray(userConfig.disabled_providers)
      ? { disabled_providers: userConfig.disabled_providers }
      : {}),
    share: "disabled",
    permission,
    default_agent: OPENCODE_TOOL_FREE_AGENT,
    agent: { [OPENCODE_TOOL_FREE_AGENT]: { mode: "primary", permission } },
  });
}

/** nuko: the 1.x releases whose pure mode and config isolation tool-free runs were verified on. */
export const openCodeToolFreeVersionSupported = (version: string | undefined): boolean => {
  const match = /^v?(\d+)\.(\d+)\./u.exec(version ?? "");
  return match !== null && Number(match[1]) === 1 && Number(match[2]) >= 19;
};

const sameRecord = (left: unknown, right: Record<string, unknown>) =>
  typeof left === "object" &&
  left !== null &&
  JSON.stringify(Object.entries(left).sort(([a], [b]) => a.localeCompare(b))) ===
    JSON.stringify(Object.entries(right).sort(([a], [b]) => a.localeCompare(b)));

/**
 * nuko: what in a tool-free run's final config (managed config at /etc/opencode, an account's or
 * a well-known server's config still load) could start an MCP server, list a skill, share the
 * session or loosen the rules. Empty when the run can start.
 */
export function openCodeToolFreeConfigProblems(config: {
  readonly mcp?: Readonly<Record<string, unknown>> | undefined;
  readonly skills?: {
    readonly paths?: ReadonlyArray<string>;
    readonly urls?: ReadonlyArray<string>;
  };
  readonly share?: string | undefined;
  readonly permission?: unknown;
  readonly small_model?: unknown;
  readonly experimental?: { readonly openTelemetry?: unknown } | undefined;
  readonly agent?: Readonly<
    Record<
      string,
      | { readonly permission?: unknown; readonly model?: unknown; readonly options?: unknown }
      | undefined
    >
  >;
}): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const mcp = Object.keys(config.mcp ?? {});
  if (mcp.length > 0) problems.push(`MCP servers ${mcp.join(", ")}`);
  if (config.experimental?.openTelemetry) problems.push("OpenTelemetry prompt tracing");
  if ((config.skills?.paths?.length ?? 0) + (config.skills?.urls?.length ?? 0) > 0) {
    problems.push("skill sources");
  }
  if (config.share !== "disabled") problems.push("session sharing");
  if (!sameRecord(config.permission, OPENCODE_TOOL_FREE_CONFIG_PERMISSION)) {
    problems.push("permission rules");
  }
  if (
    !sameRecord(
      config.agent?.[OPENCODE_TOOL_FREE_AGENT]?.permission,
      OPENCODE_TOOL_FREE_CONFIG_PERMISSION,
    )
  ) {
    problems.push(`the ${OPENCODE_TOOL_FREE_AGENT} agent's rules`);
  }
  // A model set for an agent (compaction, title, summary), directly or through its request
  // options, or a small model could receive the run's transcript on another provider.
  // OpenCode fills in an empty `options` on every agent, so only a non-empty one counts.
  const hasOptions = (options: unknown) =>
    typeof options === "object" && options !== null && Object.keys(options).length > 0;
  const otherModels = Object.entries(config.agent ?? {}).flatMap(([name, agent]) =>
    agent?.model === undefined && !hasOptions(agent?.options) ? [] : [name],
  );
  if (otherModels.length > 0) problems.push(`agent models for ${otherModels.join(", ")}`);
  if (config.small_model !== undefined) problems.push("a small model");
  return problems;
}

/**
 * nuko: a tool-free run's server, in an empty folder removed with the scope, reads no config
 * folder of the user's (custom tools there run on import, before any rule) and gets only the
 * model settings a first server read. It fails closed when its final config could still start an
 * MCP server, list a skill, share the session or loosen the rules.
 */
export const openOpenCodeToolFreeServer = Effect.fnUntraced(function* <E>(input: {
  readonly runtime: OpenCodeRuntime.OpenCodeRuntime["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly settings: {
    readonly binaryPath: string;
    readonly serverUrl: string;
    readonly serverPassword: SettingsSecretValue | undefined;
  };
  readonly environment: NodeJS.ProcessEnv | undefined;
  readonly fail: (detail: string) => E;
}) {
  const { runtime, fileSystem, settings } = input;
  if (settings.serverUrl.trim() !== "") {
    return yield* Effect.fail(
      input.fail(
        "A tool-free run needs an OpenCode server T3 starts; a configured server URL is shared.",
      ),
    );
  }
  const scope = yield* Effect.scope;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "nuko-tool-free-" });
  const configHome = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "nuko-tool-free-config-",
  });
  const serverPassword = settingsSecretLiteral(settings.serverPassword);
  const connect = (environment: NodeJS.ProcessEnv) =>
    runtime.connectToOpenCodeServer({
      binaryPath: settings.binaryPath,
      directory,
      ...(serverPassword ? { serverPassword } : {}),
      environment,
    });
  const readConfig = (connection: OpenCodeRuntime.OpenCodeServerConnection) =>
    runtime
      .createOpenCodeSdkClient({
        baseUrl: connection.url,
        directory,
        ...(connection.serverPassword !== undefined
          ? { serverPassword: connection.serverPassword }
          : {}),
      })
      .pipe(
        Effect.flatMap((client) =>
          OpenCodeRuntime.runOpenCodeSdk("config.get", (signal) =>
            client.config.get(undefined, { signal }),
          ),
        ),
      );
  const probeScope = yield* Scope.fork(scope);
  // An inherited OpenTelemetry exporter could receive the prompt, so no server gets one.
  const baseEnvironment = Object.fromEntries(
    Object.entries(input.environment ?? {}).filter(([name]) => !name.startsWith("OTEL_")),
  );
  const probe = yield* connect({
    ...baseEnvironment,
    ...OPENCODE_TOOL_FREE_ENVIRONMENT,
  }).pipe(Effect.provideService(Scope.Scope, probeScope));
  // Older servers load plugins while answering the first request, so check before any.
  if (!openCodeToolFreeVersionSupported(probe.version)) {
    return yield* Effect.fail(
      input.fail(`A tool-free run needs OpenCode 1.19 or later 1.x; this is ${probe.version}.`),
    );
  }
  // Reading the config imports no tool and starts no MCP server.
  const userConfig = (yield* readConfig(probe)).data ?? {};
  yield* Scope.close(probeScope, Exit.void);
  const environment: NodeJS.ProcessEnv = {
    ...baseEnvironment,
    ...OPENCODE_TOOL_FREE_ENVIRONMENT,
    // OpenCode reads its config folders from these: $XDG_CONFIG_HOME/opencode and ~/.opencode.
    XDG_CONFIG_HOME: configHome,
    OPENCODE_TEST_HOME: configHome,
    OPENCODE_CONFIG_CONTENT: openCodeToolFreeConfigContent(userConfig),
  };
  for (const name of OPENCODE_TOOL_FREE_DROPPED_VARIABLES) delete environment[name];
  const connection = yield* connect(environment);
  if (!openCodeToolFreeVersionSupported(connection.version)) {
    return yield* Effect.fail(
      input.fail(
        `A tool-free run needs OpenCode 1.19 or later 1.x; this is ${connection.version}.`,
      ),
    );
  }
  const problems = openCodeToolFreeConfigProblems((yield* readConfig(connection)).data ?? {});
  if (problems.length > 0) {
    return yield* Effect.fail(
      input.fail(`A tool-free run's OpenCode config still sets ${problems.join(", ")}.`),
    );
  }
  return { directory, connection };
});
