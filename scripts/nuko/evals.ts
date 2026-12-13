// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-console -- Standalone Nuko test tooling.
// Runs the Nuko behavior cases through the machine's subscription proxy and prints a pass table.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  envValue,
  liveModels,
  pickInstance,
  readMachineSettings,
  requireLocalRelay,
} from "./providerSettings.ts";

const repo = NodePath.resolve(import.meta.dirname, "../..");
const evalsDir = NodePath.join(repo, "evals");
const casesFile = NodePath.join(evalsDir, "mcp-tool-use/cases/nuko.ndjson");

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string", multiple: true },
    "shell-model": { type: "string" },
    samples: { type: "string", default: "2" },
    case: { type: "string", multiple: true },
    // Reruns only the cases that failed in an earlier results.jsonl.
    "failed-in": { type: "string" },
    out: { type: "string" },
    "claude-instance": { type: "string" },
    "anthropic-base-url": { type: "string" },
    concurrency: { type: "string", default: "6" },
    "dry-run": { type: "boolean", default: false },
  },
});

const settings = readMachineSettings();
const claude = pickInstance(settings, "claudeAgent", values["claude-instance"]);
const anthropicBaseUrl =
  values["anthropic-base-url"] ??
  process.env.T3CODE_EVAL_ANTHROPIC_BASE_URL ??
  envValue(claude.instance, "ANTHROPIC_BASE_URL");
if (anthropicBaseUrl === undefined)
  throw new Error(
    `Provider instance ${claude.id} sets no ANTHROPIC_BASE_URL; pass --anthropic-base-url.`,
  );
requireLocalRelay(anthropicBaseUrl);
// The harness's own model lists, from the harness, so this script never repeats them.
const listed = NodeChildProcess.execFileSync(
  process.execPath,
  ["mcp-tool-use/run.ts", "--models"],
  { cwd: evalsDir, encoding: "utf8" },
);
const { models: harnessModels, proxyShellModels } = JSON.parse(listed) as {
  models: Array<string>;
  proxyShellModels: Array<string>;
};
const live = values["dry-run"] ? undefined : await liveModels(anthropicBaseUrl);
const hidden = new Set(
  Object.entries(settings.instances)
    .filter(([, instance]) => instance.driver === "codex")
    .flatMap(([id]) => settings.hiddenModels[id] ?? []),
);
// Default: the first Codex model the harness runs that the proxy serves and the owner has not hidden.
const models =
  values.model ??
  harnessModels
    .filter((model) => model.startsWith("gpt-") && (live?.has(model) ?? true) && !hidden.has(model))
    .slice(0, 1);
if (models.length === 0)
  throw new Error("No harness Codex model is live and visible; pass --model.");
for (const model of models) {
  if (!harnessModels.includes(model))
    throw new Error(`The eval harness has no ${model}. It runs ${harnessModels.join(", ")}.`);
  if (live && !live.has(model)) throw new Error(`The proxy does not serve ${model} now.`);
}
// The harness's last proxy shell model is the one its README recommends (Terra).
const shellModel =
  values["shell-model"] ??
  [...proxyShellModels].toReversed().find((model) => live?.has(model) ?? true);
if (shellModel === undefined) throw new Error("No proxy shell model is live; pass --shell-model.");

const cases = (() => {
  if (values.case) return values.case.flatMap((ids) => ids.split(","));
  const failedIn = values["failed-in"];
  if (failedIn === undefined) return undefined;
  const rows = NodeFS.readFileSync(failedIn, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: string; pass: boolean; error?: string });
  return [...new Set(rows.filter((row) => !row.pass || row.error).map((row) => row.id))];
})();
if (cases?.length === 0) {
  console.log("No failing cases to rerun.");
  process.exit(0);
}

if (values.out !== undefined && models.length > 1)
  console.log(`Several models: each writes to <--out>/<model>.`);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const summaries: Array<string> = [];
for (const model of models) {
  const out = NodePath.resolve(
    values.out === undefined
      ? NodePath.join(evalsDir, "runs", `nuko-${model}-${stamp}`)
      : models.length > 1
        ? NodePath.join(values.out, model)
        : values.out,
  );
  const args = [
    "--env-file-if-exists=../.env",
    "mcp-tool-use/run.ts",
    "--cases",
    casesFile,
    "--model",
    model,
    "--shell-model",
    shellModel,
    "--samples",
    values.samples,
    "--concurrency",
    values.concurrency,
    "--out",
    out,
    // The Nuko cases are written for the fixture owner Alex (he).
    "--owner-name",
    "Alex",
    "--owner-pronouns",
    "he",
    ...(cases ? ["--case", cases.join(",")] : []),
    ...(values["dry-run"] ? ["--dry-run"] : []),
  ];
  console.log(`\n${model} (shell ${shellModel}) -> ${out}`);
  const run = NodeChildProcess.spawnSync(process.execPath, args, {
    cwd: evalsDir,
    stdio: values["dry-run"] ? ["ignore", "ignore", "inherit"] : ["ignore", "inherit", "inherit"],
    // Subscription only: no paid Anthropic key from this shell reaches the run. The harness also
    // drops the root .env's key whenever the relay URL is set.
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => name !== "ANTHROPIC_API_KEY" && name !== "ANTHROPIC_AUTH_TOKEN",
        ),
      ),
      T3CODE_EVAL_ANTHROPIC_BASE_URL: anthropicBaseUrl,
    },
  });
  if (run.status !== 0) throw new Error(`The eval run for ${model} exited with ${run.status}.`);
  if (values["dry-run"]) {
    console.log(`${model}: every selected case built.`);
    continue;
  }
  summaries.push(passTable(model, NodePath.join(out, "results.jsonl")));
}
console.log(summaries.join("\n"));

function passTable(model: string, file: string) {
  const rows = NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          id: string;
          kind: string;
          pass: boolean;
          error?: string;
          checks?: Array<{ pass: boolean; check: string }>;
        },
    );
  const ids = [...new Set(rows.map((row) => row.id))];
  const graded = rows.filter((row) => row.error === undefined);
  const lines = ids.map((id) => {
    const mine = rows.filter((row) => row.id === id);
    const ok = mine.filter((row) => !row.error);
    const passed = ok.filter((row) => row.pass).length;
    const errored = mine.length - ok.length;
    const failedCheck = ok.flatMap((row) => row.checks ?? []).find((check) => !check.pass);
    const why = failedCheck?.check ?? "";
    return `| ${id} | ${mine[0]?.kind ?? ""} | ${passed}/${ok.length}${errored ? ` (${errored} errored)` : ""} | ${passed === ok.length ? "" : why.replace(/\|/g, "/").slice(0, 80)} |`;
  });
  return [
    `\n## ${model}: ${graded.filter((row) => row.pass).length}/${graded.length} samples passed (${file})`,
    "",
    "| Case | Kind | Pass | First failed check |",
    "| --- | --- | --- | --- |",
    ...lines,
  ].join("\n");
}
