// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect, effecttsgo/global-console, effecttsgo/global-error-in-effect-failure, effecttsgo/multiple-effect-provide -- A read-only diagnostic CLI.
/**
 * The nightly day review run once by hand, read-only, on OpenCode's v1 runtime: real model calls,
 * record written to --out. Flags: --out --db --base-dir --bot --since --until --model --variant
 * --fallback-model (none drops it) --fallback-variant --opencode-binary --chunk-chars --max-chunks
 * --machine-label --linked. Without --model it uses the dream routine's OpenCode models.
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as OpenCodeRuntime from "../../../packages/provider-opencode/src/server/OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "../../../packages/provider-opencode/src/server/OpenCodeServerLedger.ts";
import * as OpenCodeServerOwner from "../../../packages/provider-opencode/src/server/OpenCodeServerOwner.ts";
import { makeOpenCodeTextGeneration as makeOpenCodeV1 } from "../../../packages/provider-opencode/src/server/textGeneration.ts";
import * as TestProviderHost from "../../../packages/provider-testing/src/TestProviderHost.ts";
import { computeDayReview, dayReviewSection } from "../src/nuko/dayReview/dayReview.ts";
import { readStandingRules, textGenerationDayReview } from "../src/nuko/dayReview/routine.ts";
import { previousDayReview } from "../src/nuko/dayReview/store.ts";
import { formatMiamiTime } from "../src/nuko/dayReview/time.ts";

const { values: flags } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    db: { type: "string" },
    "base-dir": { type: "string" },
    bot: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    model: { type: "string" },
    variant: { type: "string" },
    "fallback-model": { type: "string" },
    "fallback-variant": { type: "string" },
    "opencode-binary": { type: "string", default: "opencode" },
    "chunk-chars": { type: "string" },
    "max-chunks": { type: "string" },
    "machine-label": { type: "string", default: NodeOS.hostname() },
    linked: { type: "boolean", default: false },
  },
});

if (flags.out === undefined) {
  console.error("--out <file> is required.");
  process.exit(2);
}
const home = NodeOS.homedir();
const dbPath = flags.db ?? NodePath.join(home, ".nuko", "userdata", "statev2.sqlite");
const baseDir = flags["base-dir"] ?? NodePath.join(home, ".nuko");
if (!NodeFS.existsSync(dbPath)) {
  console.error(`No database at ${dbPath}.`);
  process.exit(2);
}

const decodeSelection = Schema.decodeUnknownSync(Schema.fromJsonString(ModelSelection));

/**
 * The server's settings: under --base-dir when given (a copied --db may sit in a folder without
 * them), else next to the database. Null when none can be read.
 */
const settingsPath = [
  ...(flags["base-dir"] === undefined
    ? []
    : [NodePath.join(flags["base-dir"], "userdata", "settings.json")]),
  NodePath.join(NodePath.dirname(dbPath), "settings.json"),
].find((path) => NodeFS.existsSync(path));
const settings: { readonly providerInstances?: Record<string, unknown> } | null = (() => {
  if (settingsPath === undefined) return null;
  try {
    return JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
  } catch {
    return null;
  }
})();
/** Each provider instance's driver from the server's settings; a default instance is its driver. */
const instanceDrivers: Record<string, unknown> = settings?.providerInstances ?? {};
const driverOf = (selection: ModelSelection): string => {
  const entry = instanceDrivers[selection.instanceId];
  const driver =
    entry !== null && typeof entry === "object"
      ? (entry as { driver?: unknown }).driver
      : undefined;
  return typeof driver === "string" ? driver : selection.instanceId;
};

/**
 * Why a saved OpenCode instance cannot run here: the dry run starts the local binary, so a server
 * URL would be silently ignored. Instance environment variables (such as a provider key) must be
 * set in this shell, since saved secret values are not readable here.
 */
const ignoredInstanceSettings = (selection: ModelSelection): string | null => {
  const entry = instanceDrivers[selection.instanceId];
  if (entry === null || typeof entry !== "object") return null;
  const { config, environment } = entry as { config?: unknown; environment?: unknown };
  const serverUrl =
    config !== null && typeof config === "object"
      ? (config as { serverUrl?: unknown }).serverUrl
      : undefined;
  if (typeof serverUrl === "string" && serverUrl.trim() !== "") return "a server URL";
  if (Array.isArray(environment)) {
    // Plain values are passed through; a secret one must come from this shell.
    const missing = environment.flatMap((variable) => {
      const { name, sensitive } = variable as { name?: unknown; sensitive?: unknown };
      return typeof name === "string" && sensitive === true && process.env[name] === undefined
        ? [name]
        : [];
    });
    // Only a variable the model's provider reads matters (MCP headers never reach a tool-free
    // run), and a missing one fails that call, so this warns instead of refusing.
    if (missing.length > 0)
      console.warn(`Not set in this shell, not passed: ${missing.join(", ")}`);
  }
  return null;
};

/** The instance's saved non-secret environment values, which the local binary also needs. */
const plainInstanceEnvironment = (selection: ModelSelection): Record<string, string> => {
  const entry = instanceDrivers[selection.instanceId] as { environment?: unknown } | undefined;
  if (!Array.isArray(entry?.environment)) return {};
  return Object.fromEntries(
    entry.environment.flatMap((variable) => {
      const { name, value, sensitive } = variable as {
        name?: unknown;
        value?: unknown;
        sensitive?: unknown;
      };
      return typeof name === "string" && typeof value === "string" && sensitive !== true
        ? [[name, value]]
        : [];
    }),
  );
};

/** Temporary folders this run made, removed on exit whatever happens. */
const tempDirs: Array<string> = [];
const makeTempDir = (prefix: string) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

/** `instance:model` plus an optional variant. */
const selectionFlag = (value: string, variant: string | undefined): ModelSelection => {
  const at = value.indexOf(":");
  if (at <= 0) throw new Error(`Write a model as instance:model, not "${value}".`);
  return {
    instanceId: ProviderInstanceId.make(value.slice(0, at)),
    model: value.slice(at + 1),
    ...(variant === undefined ? {} : { options: [{ id: "variant", value: variant }] }),
  };
};

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const routines = yield* sql<{
    readonly task_id: string;
    readonly bot_thread_id: string;
    readonly fallback_model_json: string | null;
    readonly model_selection_json: string;
  }>`
    SELECT r.task_id, r.bot_thread_id, r.fallback_model_json, t.model_selection_json
    FROM nuko_routines r INNER JOIN scheduled_tasks t ON t.task_id = r.task_id
    WHERE r.kind = 'dream'
  `.pipe(Effect.orElseSucceed(() => []));
  const routine =
    routines.find((row) => flags.bot === undefined || row.bot_thread_id === flags.bot) ?? null;
  const botThreadId = flags.bot ?? routine?.bot_thread_id ?? null;
  const primary =
    flags.model !== undefined
      ? selectionFlag(flags.model, flags.variant)
      : routine === null
        ? null
        : decodeSelection(routine.model_selection_json);
  const fallback =
    flags["fallback-model"] === "none"
      ? null
      : flags["fallback-model"] !== undefined
        ? selectionFlag(flags["fallback-model"], flags["fallback-variant"])
        : routine?.fallback_model_json
          ? decodeSelection(routine.fallback_model_json)
          : null;
  if (primary === null) {
    return yield* Effect.fail(new Error("No dream routine found: pass --model instance:model."));
  }
  // Without settings no instance's driver or server URL can be checked, so only models named
  // here on the default OpenCode instance run.
  const named = (flag: string | undefined, selection: ModelSelection | null) =>
    selection === null || (flag !== undefined && selection.instanceId === "opencode");
  if (
    settings === null &&
    !(named(flags.model, primary) && named(flags["fallback-model"], fallback))
  ) {
    return yield* Effect.fail(
      new Error(
        "No server settings found to check the models' providers. Pass --base-dir, or pass --model opencode:<model> and --fallback-model opencode:<model> or none.",
      ),
    );
  }
  for (const [role, selection, flag] of [
    ["model", primary, "--model"],
    ["fallback model", fallback, "--fallback-model"],
  ] as const) {
    if (selection === null) continue;
    const ignored = driverOf(selection) === "opencode" ? ignoredInstanceSettings(selection) : null;
    if (ignored !== null) {
      return yield* Effect.fail(
        new Error(
          `The dry run starts the local opencode binary, but the ${role} instance ${selection.instanceId} sets ${ignored} it would ignore. Pass ${flag} with an instance that sets neither.`,
        ),
      );
    }
    if (driverOf(selection) === "opencode") continue;
    return yield* Effect.fail(
      new Error(
        `The dry run calls OpenCode models only; the ${role} ${selection.instanceId}:${selection.model} uses ${driverOf(selection)}. Pass ${flag} opencode:<model>${role === "fallback model" ? " or --fallback-model none" : ""}.`,
      ),
    );
  }

  const until = flags.until ?? new Date().toISOString();
  const previous =
    flags.since !== undefined || routine === null
      ? null
      : yield* previousDayReview(sql, routine.task_id, "dry-run").pipe(
          Effect.orElseSucceed(() => null),
        );
  const standingRules =
    botThreadId === null
      ? ""
      : yield* readStandingRules(
          [baseDir, NodePath.dirname(dbPath)].find((dir) =>
            NodeFS.existsSync(NodePath.join(dir, "bots")),
          ) ?? baseDir,
          ThreadId.make(botThreadId),
        );

  // The model runs in an empty folder; OpenCode keeps its own state in another temp folder.
  const cwd = makeTempDir("nuko-day-review-cwd-");
  const stateDir = makeTempDir("nuko-day-review-oc-");
  const runtime = OpenCodeRuntime.layer.pipe(
    Layer.provide(OpenCodeServerLedger.layer({ stateDir })),
  );
  const generation = yield* Effect.gen(function* () {
    const owner = yield* OpenCodeServerOwner.make({
      binaryPath: flags["opencode-binary"],
      directory: cwd,
      environment: { ...plainInstanceEnvironment(primary), ...process.env },
    });
    return yield* makeOpenCodeV1(
      {
        enabled: true,
        binaryPath: flags["opencode-binary"],
        serverUrl: "",
        serverPassword: "",
        customModels: [],
      } as never,
      process.env,
    ).pipe(Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, owner));
  }).pipe(
    Effect.provide(runtime),
    Effect.provide(TestProviderHost.layer({ cwd, runBackgroundWork: false })),
  );

  const record = yield* computeDayReview(
    {
      sql,
      occurrenceId: `dry-run:${until}`,
      taskId: routine?.task_id ?? "dry-run",
      botThreadId: botThreadId ?? "dry-run",
      startedAt: until,
      machine: flags["machine-label"],
      environmentId: null,
      primary,
      fallback,
      generate: textGenerationDayReview(generation, cwd),
      linked: null,
      standingRules,
      ...(flags.since === undefined ? {} : { windowStart: flags.since }),
      ...(flags["chunk-chars"] === undefined ? {} : { chunkChars: Number(flags["chunk-chars"]) }),
      ...(flags["max-chunks"] === undefined ? {} : { maxChunks: Number(flags["max-chunks"]) }),
    },
    previous,
  );
  return { record, section: dayReviewSection(record) };
});

const result = await Effect.runPromise(
  program.pipe(
    Effect.scoped,
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer, Path.layer),
    ),
  ),
).finally(() => {
  for (const dir of tempDirs) NodeFS.rmSync(dir, { recursive: true, force: true });
});

NodeFS.writeFileSync(flags.out, `${JSON.stringify(result, null, 2)}\n`);
const { record } = result;
const total = (key: "inputTokens" | "outputTokens" | "reasoningTokens") =>
  record.calls.reduce((sum, call) => sum + (call[key] ?? 0), 0);
console.log(`Day review ${record.status}${record.error === null ? "" : `: ${record.error}`}`);
console.log(
  `Window ${formatMiamiTime(record.windowStart)} to ${formatMiamiTime(record.windowEnd)}`,
);
for (const machine of record.machines) {
  console.log(
    `  ${machine.machine}: ${machine.reachable ? `${machine.threads} threads` : "unreachable"}, ${machine.findings} findings`,
  );
}
console.log("Calls:");
for (const call of record.calls) {
  console.log(
    `  chunk ${call.chunk} ${call.instanceId}:${call.model}${call.variant === null ? "" : ` (${call.variant})`}${call.fallback ? " fallback" : ""}: in ${call.inputTokens ?? "?"} out ${call.outputTokens ?? "?"} reasoning ${call.reasoningTokens ?? "?"} cost ${call.costUsd ?? "?"} ${call.durationMs} ms${call.error === null ? "" : ` error: ${call.error}`}`,
  );
}
console.log(
  `Total tokens: in ${total("inputTokens")}, out ${total("outputTokens")}, reasoning ${total("reasoningTokens")}`,
);
console.log(`Findings: ${record.findings.length}. Record written to ${flags.out}.`);
if (flags.linked) {
  console.log(
    "Linked machines: this script reads only this machine's database. Run it on each linked machine with --machine-label, or let the nightly dream read them through the server.",
  );
}
