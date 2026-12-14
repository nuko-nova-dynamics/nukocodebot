// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone CLI for one RSI climb.
// Usage: node apps/server/scripts/nuko/rsi-hillclimb.ts --cap-usd 10 --input-usd-per-mtok <$> --output-usd-per-mtok <$>
//          [--model-tier opus | --model <id>] [--max-epochs n] [--arms n] [--out dir]   (or --dry-run)
//        node apps/server/scripts/nuko/rsi-hillclimb.ts --replay <ledger.jsonl>
// Nothing here applies a change: a confirmed winner is written as a t3_bot_rsi proposal for a Bot to file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import {
  DEFAULT_HILLCLIMB_MIN_EFFECT,
  parseHillclimbLedgerJsonl,
  replayHillclimbLedger,
} from "../../src/nuko/rsi/hillclimb.ts";
import {
  createFakeModel,
  createMessagesApiModel,
  resolveLiveClaudeModel,
  runHillclimb,
} from "../../src/nuko/rsi/hillclimbRunner.ts";

const positive = (raw: string | undefined, name: string): number => {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`--${name} must be a positive number.`);
  return value;
};

export async function runHillclimbCli(argv: ReadonlyArray<string>): Promise<number> {
  const { values: args } = NodeUtil.parseArgs({
    args: argv.filter((arg) => arg !== "--"),
    options: {
      "climb-id": { type: "string" },
      "cap-usd": { type: "string" },
      "max-epochs": { type: "string", default: "1" },
      arms: { type: "string", default: "2" },
      "min-effect": { type: "string" },
      model: { type: "string" },
      "model-tier": { type: "string", default: "opus" },
      "input-usd-per-mtok": { type: "string" },
      "output-usd-per-mtok": { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      replay: { type: "string" },
    },
  });
  // Replay uses the threshold the climb recorded unless one is given here.
  const minEffect = args["min-effect"] === undefined ? undefined : Number(args["min-effect"]);

  if (args.replay !== undefined) {
    const replayed = replayHillclimbLedger(
      parseHillclimbLedgerJsonl(NodeFS.readFileSync(args.replay, "utf8")),
      { minEffect },
    );
    const { epochSelections: _epochs, ...summary } = replayed;
    console.log(JSON.stringify(summary, null, 2));
    return replayed.reproducesRecord ? 0 : 1;
  }

  const capUsd = positive(args["cap-usd"], "cap-usd");
  const climbId =
    args["climb-id"] ?? `rsi-climb-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}`;
  const outDir = args.out ?? NodePath.join("/tmp", "nuko-rsi-hillclimb", climbId);
  const dryRun = args["dry-run"] === true;
  const modelId = dryRun
    ? undefined
    : await resolveLiveClaudeModel({ modelFlag: args.model, tier: args["model-tier"] ?? "opus" });
  // The published per-million-token prices of that model; they bound and charge every call.
  const model =
    modelId === undefined
      ? createFakeModel({
          costUsd: 0.01,
          marker: "Set a wake before ending a turn that leaves work pending.",
        })
      : createMessagesApiModel({
          modelId,
          inputUsdPerMTok: positive(args["input-usd-per-mtok"], "input-usd-per-mtok"),
          outputUsdPerMTok: positive(args["output-usd-per-mtok"], "output-usd-per-mtok"),
        });

  const result = await runHillclimb({
    climbId,
    capUsd,
    maxEpochs: positive(args["max-epochs"], "max-epochs"),
    armsPerEpoch: positive(args.arms, "arms"),
    minEffect: minEffect ?? DEFAULT_HILLCLIMB_MIN_EFFECT,
    proposeWinner: !dryRun,
    model,
    modelId,
    outDir,
  });
  if (result.rsiProposal !== null) {
    NodeFS.writeFileSync(
      NodePath.join(outDir, "rsi-proposal.json"),
      `${JSON.stringify(result.rsiProposal, null, 2)}\n`,
    );
  }
  const { ledgerEntries: _ledger, replay, rsiProposal, ...summary } = result;
  console.log(
    JSON.stringify(
      {
        ...summary,
        model: modelId ?? "dry-run",
        capUsd,
        reproducesRecord: replay.reproducesRecord,
        outDir,
        hasRsiProposal: rsiProposal !== null,
      },
      null,
      2,
    ),
  );
  return 0;
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  process.exitCode = await runHillclimbCli(process.argv.slice(2));
}
