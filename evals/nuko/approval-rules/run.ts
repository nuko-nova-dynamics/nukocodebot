#!/usr/bin/env node
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../apps/server/src/config.ts";
import {
  nukoApprovalRulesPrompt,
  nukoDecideFromRuleAnswer,
} from "../../../apps/server/src/nuko/approvalRules.ts";
import * as ClaudeTextGeneration from "../../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { cases } from "./cases.ts";
import { gradeDecision } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    model: { type: "string" },
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    samples: { type: "string" },
  },
});
if (!values.model || !values.out) throw new Error("Use --model <model> --out <directory>.");
const model = values.model;
const outputDirectory = values.out;
const samples = Number(values.samples ?? "3");
const decodeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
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
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rules-eval-" });
    const generation = yield* ClaudeTextGeneration.makeClaudeTextGeneration(decodeSettings({}));
    const generate = generation.generateStandbySummary;
    if (generate === undefined) throw new Error("The Claude generator has no tool-free mode.");
    const results: Array<{
      id: string;
      sample: number;
      expect: string;
      decision: string;
      answer: string;
      passed: boolean;
    }> = [];
    const random = yield* SecureRandom.SecureRandom;
    for (const entry of selected) {
      for (let sample = 0; sample < samples; sample++) {
        const nonce = (yield* random.uuidV4()).replaceAll("-", "");
        const answer = yield* generate({
          cwd,
          modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model },
          prompt: nukoApprovalRulesPrompt(entry.rules, entry.action, nonce),
        }).pipe(
          Effect.map(({ summary }) => summary),
          Effect.catch((error) => Effect.succeed(`ERROR: ${error.detail}`)),
        );
        const decision = nukoDecideFromRuleAnswer(entry.rules, answer);
        results.push({
          id: entry.id,
          sample,
          expect: entry.expect,
          decision: decision.kind,
          answer,
          passed: gradeDecision(entry.expect, decision.kind),
        });
      }
    }
    // A case fails when half or more of its samples fail.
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
        `# Approval rules eval (${model})`,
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
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-rules-eval-state-" }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  ),
);
