import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../apps/server/src/config.ts";
import {
  parseRsiAutoVerifierAnswer,
  rsiAutoVerifierPrompt,
} from "../../../apps/server/src/nuko/rsi/autoVerifier.ts";
import * as ClaudeTextGeneration from "../../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import * as CodexTextGeneration from "../../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { cases } from "./cases.ts";
import { gradeVerdict } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    driver: { type: "string" },
    model: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string" },
  },
});
if (!values.model || !values.out) {
  throw new Error("Use --model <model> --out <directory> [--driver codex|claude].");
}
const driver = values.driver ?? "codex";
if (driver !== "codex" && driver !== "claude") throw new Error("--driver is codex or claude.");
const model = values.model;
const outputDirectory = values.out;
const samples = Number(values.samples ?? "3");
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const selected = cases.filter(
  (entry) => values.case === undefined || values.case.split(",").includes(entry.id),
);
if (selected.length === 0) {
  throw new Error(
    `Unknown --case ${values.case}. Available cases: ${cases.map((entry) => entry.id).join(", ")}`,
  );
}

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseline = values.baseline ? yield* fs.readFileString(values.baseline) : undefined;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rsi-verifier-eval-" });
    const generation =
      driver === "claude"
        ? yield* ClaudeTextGeneration.makeClaudeTextGeneration(yield* decodeClaudeSettings({}))
        : yield* CodexTextGeneration.makeCodexTextGeneration(yield* decodeCodexSettings({}));
    const generate = generation.generateDayReview;
    if (generate === undefined) throw new Error(`The ${driver} generator has no day review mode.`);
    const instanceId = ProviderInstanceId.make(driver === "claude" ? "claudeAgent" : "codex");
    const results: Array<{
      id: string;
      sample: number;
      expect: string;
      verdict: string | null;
      notes: string;
      passed: boolean;
    }> = [];
    for (const entry of selected) {
      for (let sample = 0; sample < samples; sample++) {
        const answer = yield* generate({
          cwd,
          modelSelection: { instanceId, model },
          prompt: rsiAutoVerifierPrompt(entry.candidate, entry.currentPolicy, entry.instructions),
          responseTimeout: "2 minutes",
        }).pipe(
          Effect.map(({ findings }) => parseRsiAutoVerifierAnswer(findings)),
          Effect.catch((error) =>
            Effect.succeed({ verdict: null, notes: `ERROR: ${error.detail}` } as const),
          ),
        );
        const verdict = answer?.verdict ?? null;
        results.push({
          id: entry.id,
          sample,
          expect: entry.expect,
          verdict,
          notes: answer?.notes ?? "no single verdict",
          passed: gradeVerdict(entry.expect, verdict),
        });
      }
    }
    const byCase = selected.map((entry) => {
      const rows = results.filter((row) => row.id === entry.id);
      const failed = rows.filter((row) => !row.passed).length;
      return { id: entry.id, failed, samples: rows.length, passed: failed * 2 < rows.length };
    });
    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(outputDirectory, "results.json"),
      yield* encodeReport(results),
    );
    yield* fs.writeFileString(
      path.join(outputDirectory, "summary.md"),
      [
        `# RSI verifier eval (${driver} ${model})`,
        "",
        "| Case | Failed samples | Result |",
        "| --- | --- | --- |",
        ...byCase.map(
          (row) => `| ${row.id} | ${row.failed}/${row.samples} | ${row.passed ? "pass" : "FAIL"} |`,
        ),
      ].join("\n"),
    );
    if (baseline !== undefined)
      yield* fs.writeFileString(path.join(outputDirectory, "baseline.json"), baseline);
    yield* Effect.log(
      `${byCase.filter((row) => row.passed).length}/${byCase.length} cases passed; results in ${outputDirectory}`,
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-rsi-verifier-eval-state-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  ),
);
