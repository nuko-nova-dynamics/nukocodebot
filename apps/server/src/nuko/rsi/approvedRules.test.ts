import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import { NUKO_BOT_RULES } from "../botRules.ts";
import { ensureBotWakeBatch } from "../botWakeBatch.ts";
import { ensureCorrectionTables } from "../dayReview/corrections.ts";
import { memoryFolderName } from "../../bots/BotService.ts";
import { setNukoOwner } from "../owner.ts";
import { botInstructions } from "../standingRules.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { rsiApprovalSourceKey } from "./approvalCards.ts";
import { reportApprovedRules } from "./approvedRules.ts";
import { rsiAutoVerifierPrompt } from "./autoVerifier.ts";
import { type CorrectionCause, lessonFor } from "./lessons.ts";
import { untriedLessons } from "./loopHealth.ts";
import * as RsiService from "./RsiService.ts";
import { ensureRsiTables, getImprovement, setImprovementApprovalQuestionId } from "./store.ts";

const START = Date.UTC(2026, 11, 23, 12);
const at = "2026-12-23T10:00:00.000Z";
const CHIEF = ThreadId.make("bot:chief");
const BOTS = { chief: "Avery", shop: "Shop", site: "Site", mail: "Mail", desk: "Desk" } as const;
type Bot = keyof typeof BOTS;
const idOf = (bot: Bot) => ThreadId.make(`bot:${bot}`);

const oldDatabase = Effect.gen(function* () {
  setNukoOwner(TEST_OWNER);
  const sql = yield* SqlClient.SqlClient;
  yield* ensureRsiTables(sql);
  yield* ensureBotWakeBatch(sql);
  yield* ensureCorrectionTables(sql);
  yield* sql`CREATE TABLE nuko_rsi_experiment_ledger (
    id TEXT PRIMARY KEY ON CONFLICT ABORT, experiment_id TEXT NOT NULL, bot_thread_id TEXT NOT NULL,
    domain TEXT NOT NULL, target_artifact TEXT NOT NULL, hypothesis_key TEXT NOT NULL,
    change_payload_hash TEXT NOT NULL, verdict TEXT NOT NULL, evidence_summary TEXT NOT NULL,
    reopen_condition TEXT NOT NULL, evidence_watermark TEXT NOT NULL, created_at TEXT NOT NULL
  ) WITHOUT ROWID`;
  yield* sql.unsafe(`CREATE TRIGGER nuko_rsi_experiment_ledger_no_replace
    BEFORE INSERT ON nuko_rsi_experiment_ledger
    WHEN EXISTS (SELECT 1 FROM nuko_rsi_experiment_ledger WHERE id = NEW.id
      OR (experiment_id = NEW.experiment_id
        AND NOT (verdict = 'validated' AND NEW.verdict = 'rolled_back')))
    BEGIN SELECT RAISE(ABORT, 'nuko_rsi_experiment_ledger is append-only'); END`);
  for (const [bot, title] of Object.entries(BOTS))
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json, provider_instance_id
      ) VALUES (${`bot:${bot}`}, 'project:demo', ${title}, 'opencode', 'full-access', 'default',
        ${at}, ${at}, ${`{"botConfig":{"enabled":true,"chief":${bot === "chief"}}}`}, 'opencode')`;
});

const run = <A, E>(
  test: Effect.Effect<
    A,
    E,
    | SqlClient.SqlClient
    | RsiService.RsiService
    | NukoBotChat.NukoBotChat
    | FileSystem.FileSystem
    | Path.Path
  >,
) =>
  TestClock.setTime(START).pipe(
    Effect.andThen(test),
    Effect.provide(
      RsiService.makeLayer({
        runVerifier: () =>
          Effect.succeed({
            verdict: "approved",
            verifierThreadId: "judge",
            verifierModel: "ember",
          }),
      }).pipe(
        Layer.provideMerge(Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({}))),
        Layer.provideMerge(
          Layer.effectDiscard(oldDatabase).pipe(
            Layer.provideMerge(SqlitePersistence.layerMemory),
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rules-" })),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
  );

const idea = Effect.fn("idea")(function* (bot: Bot, cause: CorrectionCause) {
  const sql = yield* SqlClient.SqlClient;
  const { title, rule, targetArtifact } = lessonFor(cause);
  const id = `imp-${bot}-${cause}`;
  yield* sql`INSERT INTO nuko_rsi_weaknesses (id, bot_thread_id, domain, source, title, evidence,
      fingerprint, severity, frequency, status, created_at, updated_at)
    VALUES (${`wk-${bot}-${cause}`}, ${idOf(bot)}, 'behavior', 'correction',
      'seen', 'seen', ${`owner_correction:${cause}`}, 4, 3,
      'targeted', ${at}, ${at})`;
  yield* sql`INSERT INTO nuko_rsi_improvements (id, bot_thread_id, weakness_id, domain, stage,
      risk_tier, title, hypothesis, target_artifact, change_summary, change_payload_json,
      baseline_metrics_json, candidate_metrics_json, holdout_passed, delta_score, requires_owner_approval,
      verifier_verdict, verifier_thread_id, verifier_model, created_at, updated_at)
    VALUES (${id}, ${idOf(bot)}, ${`wk-${bot}-${cause}`}, 'behavior', 'verified', 'guarded',
      ${title}, ${rule}, ${targetArtifact}, ${rule}, ${JSON.stringify({ text: rule })},
      '{"behavior_live_policy_quality":0.85}',
      '{"behavior_live_policy_quality":0.79,"behavior_active_sig":1}', 1, 0.058, 1, 'approved', 'judge', 'ember', ${at}, ${at})`;
  yield* sql`INSERT INTO nuko_rsi_experiment_ledger (id, experiment_id, bot_thread_id,
      domain, target_artifact, hypothesis_key, change_payload_hash, verdict, evidence_summary,
      reopen_condition, evidence_watermark, created_at)
    VALUES (${`led-${id}`}, ${id}, ${idOf(bot)},
    'behavior', ${targetArtifact}, ${id}, ${id}, 'inconclusive', 'Verifier timed out after 60s.',
    'new_live_failure', '{}', ${at})`;
  return id;
});

const oldCard = Effect.fn("oldCard")(function* (
  bot: Bot,
  cause: CorrectionCause,
  state: "open" | "closed" | "yes",
) {
  const chat = yield* NukoBotChat.NukoBotChat;
  const id = yield* idea(bot, cause);
  const { questionId } = yield* chat.ask({
    botThreadId: idOf(bot),
    question: `Approve RSI change: "${id}"?`,
    options: [{ label: "Approve and apply" }, { label: "Reject" }],
    runId: null,
    subject: rsiApprovalSourceKey(id),
  });
  yield* setImprovementApprovalQuestionId(yield* SqlClient.SqlClient, idOf(bot), id, questionId);
  if (state === "closed")
    yield* chat.closeQuestion({ botThreadId: idOf(bot), questionId, reason: "Too many cards." });
  if (state === "yes")
    yield* chat.recordAnswer({
      threadId: idOf(bot),
      questionId,
      answer: { option: 0 },
      source: "web",
    });
});

const stages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly stage: string; readonly n: number }>`
    SELECT stage, COUNT(*) AS n FROM nuko_rsi_improvements GROUP BY stage`;
  return Object.fromEntries(rows.map(({ stage, n }) => [stage, n]));
});
const openCards = Effect.gen(function* () {
  const chat = yield* NukoBotChat.NukoBotChat;
  const open = yield* Effect.forEach(Object.keys(BOTS) as Array<Bot>, (bot) =>
    chat.openQuestions(idOf(bot)),
  );
  return open.flat();
});
const answer = Effect.fn("answer")(function* (questionId: string, option: 0 | 1) {
  const rsi = yield* RsiService.RsiService;
  return yield* rsi.applyApprovalCardAnswer({
    botThreadId: CHIEF,
    improvementId: "rules",
    questionId,
    revision: 1,
    answer: { option },
  });
});

it.effect("an upgraded database: 15 ideas, one message, one card, one yes, one rollback", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      for (const cause of ["came_back", "no_follow_up", "wrong_model"] as const)
        yield* oldCard("chief", cause, "yes");
      for (const bot of ["chief", "shop", "site", "mail", "desk"] as const)
        yield* oldCard(bot, "not_as_asked", "closed");
      for (const bot of ["shop", "site", "mail"] as const)
        yield* oldCard(bot, "asked_again", "open");
      for (const bot of ["shop", "desk"] as const) yield* oldCard(bot, "stale_facts", "open");
      for (const bot of ["site", "desk"] as const) yield* oldCard(bot, "pushed_back", "closed");
      yield* oldCard("mail", "acted_unasked", "closed");

      yield* rsi.reconcile();
      assert.deepEqual(yield* stages, { adopted: 3, evaluated: 12, rejected: 1 });
      yield* rsi.reconcile();
      assert.deepEqual(yield* stages, { adopted: 3, verified: 12, rejected: 1 });
      assert.lengthOf(yield* openCards, 0);

      assert.isTrue(yield* reportApprovedRules(sql, yield* rsi.approvedRules(), START));
      assert.isFalse(
        yield* reportApprovedRules(sql, yield* rsi.approvedRules(), START + 3 * 86_400_000),
      );
      const wakes = yield* sql<{ readonly bot_thread_id: string; readonly text: string }>`
        SELECT bot_thread_id, text FROM nuko_bot_wakes`;
      assert.deepEqual(
        wakes.map(({ bot_thread_id }) => bot_thread_id),
        [CHIEF],
      );
      assert.include(
        wakes[0]!.text,
        '"Compare the result with the request" for Avery, Desk, Mail, Shop, Site',
      );

      const titles = (yield* rsi.approvedRules())!.map(({ title }) => title);
      assert.lengthOf(titles, 4);
      const refused = yield* rsi.askAboutRules(idOf("shop"), titles).pipe(Effect.flip);
      assert.include(refused.message, "Only the chief-of-staff Bot");
      const { questionId } = yield* rsi.askAboutRules(CHIEF, titles);
      const [card, ...others] = yield* openCards;
      assert.lengthOf(others, 0);
      assert.include(card!.question, "• Check facts at their source (Desk, Shop)");
      assert.notMatch(card!.question + wakes[0]!.text, /imp-|rsi:|%|ember|holdout|hypothesis/iu);

      const wait = yield* rsi.askAboutRules(CHIEF, titles).pipe(Effect.flip);
      assert.include(wait.message, "has not answered the last card");
      const yes = yield* answer(questionId, 0);
      assert.strictEqual(yes.status, "applied");
      assert.match(yes.note!, /^applied for every Bot on the card: "[^.]+"\.$/u);
      assert.include((yield* answer(questionId, 0)).note, "already carried out. applied:");
      assert.deepEqual(yield* stages, { adopted: 15, rejected: 1 });
      const rules = Effect.map(rsi.getBotSnapshot(idOf("shop")), ({ behaviorPolicy }) =>
        behaviorPolicy.strategies.map(({ rule }) => rule),
      );
      assert.sameMembers(yield* rules, [
        lessonFor("not_as_asked").rule,
        lessonFor("asked_again").rule,
        lessonFor("stale_facts").rule,
      ]);

      yield* rsi.decideImprovement({
        botThreadId: idOf("shop"),
        improvementId: "imp-shop-stale_facts",
        decision: "rollback",
      });
      assert.sameMembers(yield* rules, [
        lessonFor("not_as_asked").rule,
        lessonFor("asked_again").rule,
      ]);
    }),
  ),
);

it.effect(
  "a dismissed card leaves the rules waiting, and a no ends them until corrected again",
  () =>
    run(
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const chat = yield* NukoBotChat.NukoBotChat;
        const sql = yield* SqlClient.SqlClient;
        yield* idea("shop", "asked_again");
        yield* idea("site", "asked_again");
        const { title } = lessonFor("asked_again");
        const first = yield* rsi.askAboutRules(CHIEF, [title]);
        const [card] = yield* openCards;
        assert.include(card!.question, `• ${lessonFor("asked_again").rule} (Shop, Site) Why:`);
        yield* chat.dismissQuestion({ threadId: CHIEF, questionId: first.questionId });
        yield* rsi.reconcile();
        assert.deepEqual(yield* stages, { verified: 2 });

        const second = yield* rsi.askAboutRules(CHIEF, [title]);
        assert.strictEqual((yield* answer(second.questionId, 1)).status, "rejected");
        assert.deepEqual(yield* stages, { rejected: 2 });
        const later = "2026-12-27T12:00:00.000Z";
        const untried = Effect.map(untriedLessons(sql, idOf("shop"), later), (found) =>
          found.map(({ lesson }) => lesson.title),
        );
        assert.deepEqual(yield* untried, []);
        yield* sql`INSERT INTO nuko_rsi_corrections (message_id, bot_thread_id, cause, quote_start,
          quote_length, revision, said_at, night)
        VALUES ('m1', ${idOf("shop")}, 'asked_again', 0, 1, 'r', '2026-12-26T12:00:00.000Z', 'n')`;
        assert.deepEqual(yield* untried, [title]);
      }),
    ),
);

it.effect("the judge reads what the Bot is already told: its own, learned and shared rules", () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "t3-rules-" });
      const folder = path.join(base, "bots", memoryFolderName(CHIEF));
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(path.join(folder, "preferences.md"), "Answer in two lines.");
      const id = yield* idea("chief", "asked_again");
      const item = yield* getImprovement(yield* SqlClient.SqlClient, CHIEF, id);
      const told = yield* botInstructions(base, CHIEF, ["Open each link first."]);
      const [before, candidate] = rsiAutoVerifierPrompt(item!, null, told).split("CANDIDATE:");
      for (const text of ["Answer in two lines.", "- Open each link first.", NUKO_BOT_RULES])
        assert.include(before, text);
      assert.include(candidate, lessonFor("asked_again").rule);
    }).pipe(Effect.scoped),
  ),
);

const report = Effect.fn("report")(function* (day: number) {
  const rsi = yield* RsiService.RsiService;
  const sql = yield* SqlClient.SqlClient;
  return yield* reportApprovedRules(sql, yield* rsi.approvedRules(), START + day * 86_400_000);
});
const lastWake = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [wake] = yield* sql<{ readonly text: string }>`
    SELECT text FROM nuko_bot_wakes ORDER BY rowid DESC LIMIT 1`;
  return wake!.text;
});

const KNOWN = [
  "Name the branch in each handoff.",
  "Quote prices with their currency.",
  "Attach a screenshot to visual work.",
  "Write dates with the weekday.",
  "Group small fixes into a batch.",
  "Keep invoices in the billing folder.",
  "Reply in the language of the email.",
  "List open tasks by deadline.",
  "Link the ticket in every report.",
  "Put the total at the top of a quote.",
];
const knows = Effect.fn("knows")(function* (bot: Bot, rules: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient;
  const strategies = rules.map((rule, index) => ({
    id: `known-${index}`,
    area: "planning",
    rule,
    evidenceCount: 9,
    helpfulCount: 20 - index,
    verified: true,
  }));
  yield* sql`INSERT INTO nuko_rsi_policy_versions (id, bot_thread_id, policy_kind, version,
      policy_json, reason, active, created_at)
    VALUES (${`p-${bot}`}, ${idOf(bot)}, 'behavior', 1,
      ${JSON.stringify({ maxActiveStrategies: 10, maxTotalStrategyChars: 1800, strategies })},
      'known', 1, ${at})`;
});
const activeRules = Effect.fn("activeRules")(function* (bot: Bot) {
  const { behaviorPolicy } = yield* (yield* RsiService.RsiService).getBotSnapshot(idOf(bot));
  return behaviorPolicy.strategies.filter((one) => one.retiredAt == null).map(({ rule }) => rule);
});

it.effect(
  "a full Bot names the rule it would drop on the card, and a yes drops only that one",
  () =>
    run(
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* knows("shop", KNOWN);
        yield* idea("shop", "asked_again");
        yield* idea("site", "asked_again");
        const failed = yield* idea("mail", "asked_again");
        yield* sql`UPDATE nuko_rsi_improvements SET holdout_passed = 0 WHERE id = ${failed}`;

        const { title, rule } = lessonFor("asked_again");
        const drops = `Shop has no room for more rules, so it drops "${KNOWN[9]}" for this one.`;
        assert.isTrue(yield* report(0));
        assert.include(yield* lastWake, drops);
        assert.deepEqual(yield* stages, { verified: 2, rejected: 1 });
        assert.sameMembers(yield* activeRules("shop"), KNOWN);

        const { questionId } = yield* rsi.askAboutRules(CHIEF, [title]);
        const [card] = yield* openCards;
        assert.include(card!.question, drops);
        yield* sql`UPDATE nuko_rsi_policy_versions SET policy_json = json_set(policy_json,
        '$.strategies[0].harmfulCount', 15) WHERE id = 'p-shop'`;
        yield* answer(questionId, 0);
        assert.sameMembers(yield* activeRules("shop"), [...KNOWN.slice(0, 9), rule]);
        assert.sameMembers(yield* activeRules("site"), [rule]);
      }),
    ),
);

it.effect(
  "the owner takes back an older rule, the newer one stays, and a restart keeps both so",
  () =>
    run(
      Effect.gen(function* () {
        const rsi = yield* RsiService.RsiService;
        const sql = yield* SqlClient.SqlClient;
        yield* knows("shop", KNOWN);
        const causes = ["asked_again", "stale_facts"] as const;
        for (const cause of causes) yield* idea("shop", cause);
        const titles = causes.map((cause) => lessonFor(cause).title);
        yield* answer((yield* rsi.askAboutRules(CHIEF, titles)).questionId, 0);
        const [older, newer] = causes.map((cause) => lessonFor(cause).rule);
        assert.sameMembers(yield* activeRules("shop"), [...KNOWN.slice(0, 8), older, newer]);

        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
        INSERT INTO nuko_rsi_policy_versions (id, bot_thread_id, policy_kind, version,
          policy_json, reason, active, created_at)
        SELECT 'dream-' || i, ${idOf("shop")}, 'dream', i, '{}', 'later', i = 60, '2026-12-30T00:00:00Z'
        FROM n`;
        yield* sql`INSERT INTO nuko_rsi_improvements (id, bot_thread_id, domain, stage, risk_tier,
          title, hypothesis, target_artifact, change_summary, change_payload_json, created_at, updated_at)
        SELECT id, bot_thread_id, 'dreaming', 'rejected', 'auto_safe', id, id, 'policy:dream', id,
          '{}', created_at, created_at FROM nuko_rsi_policy_versions WHERE id LIKE 'dream-%'`;
        const seen = yield* rsi.getBotSnapshot(idOf("shop"));
        assert.includeMembers(
          seen.improvements.map(({ id }) => id),
          ["imp-shop-asked_again", "imp-shop-stale_facts"],
        );
        assert.sameMembers(
          seen.policyCheckpoints.filter(({ active }) => active).map(({ policyKind }) => policyKind),
          ["behavior", "dream"],
        );

        yield* rsi.decideImprovement({
          botThreadId: idOf("shop"),
          improvementId: "imp-shop-asked_again",
          decision: "rollback",
        });
        const kept = [...KNOWN.slice(0, 8), KNOWN[9]!, newer];
        assert.sameMembers(yield* activeRules("shop"), kept);
        yield* sql`UPDATE nuko_rsi_improvements SET updated_at = '2026-12-31T00:00:00Z'
          WHERE id LIKE 'dream-%'`;
        const { improvements } = yield* rsi.getBotSnapshot(idOf("shop"));
        assert.deepEqual(
          improvements.filter(({ stage }) => stage !== "rejected").map(({ id }) => id),
          ["imp-shop-stale_facts"],
        );

        yield* Effect.gen(function* () {
          yield* (yield* RsiService.RsiService).reconcile();
          assert.sameMembers(yield* activeRules("shop"), kept);
        }).pipe(Effect.provide(RsiService.makeLayer({})));
      }),
    ),
);

it.effect("a rule another one replaced is not in use, so it cannot be rolled back", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      yield* knows("shop", KNOWN.slice(0, 9));
      for (const cause of ["asked_again", "stale_facts"] as const) {
        yield* idea("shop", cause);
        const { questionId } = yield* rsi.askAboutRules(CHIEF, [lessonFor(cause).title]);
        yield* answer(questionId, 0);
      }
      const inUse = [...KNOWN.slice(0, 9), lessonFor("stale_facts").rule];
      assert.sameMembers(yield* activeRules("shop"), inUse);
      const refused = yield* rsi
        .decideImprovement({
          botThreadId: idOf("shop"),
          improvementId: "imp-shop-asked_again",
          decision: "rollback",
        })
        .pipe(Effect.flip);
      assert.include(refused.message, "is no longer in use");
      assert.sameMembers(yield* activeRules("shop"), inUse);
    }),
  ),
);

it.effect("a Bot that filled up after the card keeps its rules, and the rule is asked again", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      yield* idea("shop", "asked_again");
      const { title } = lessonFor("asked_again");
      const { questionId } = yield* rsi.askAboutRules(CHIEF, [title]);
      yield* knows("shop", KNOWN);
      assert.include((yield* answer(questionId, 0)).note, "not saved yet");
      assert.sameMembers(yield* activeRules("shop"), KNOWN);
      assert.isTrue(yield* report(1));
      assert.include(yield* lastWake, `it drops "${KNOWN[9]}"`);
    }),
  ),
);

it.effect("a rule for many full Bots is asked about on more than one card", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const { title } = lessonFor("asked_again");
      const long = KNOWN.map((rule) => `${rule} Do this for every job, also a small one.`);
      for (const bot of ["shop", "site", "mail", "desk"] as const) {
        yield* knows(bot, long);
        yield* idea(bot, "asked_again");
      }
      yield* answer((yield* rsi.askAboutRules(CHIEF, [title])).questionId, 0);
      const after = yield* stages;
      assert.isAbove(after.adopted ?? 0, 0);
      assert.isAbove(after.verified ?? 0, 0);
      assert.isTrue(yield* report(1));
      yield* answer((yield* rsi.askAboutRules(CHIEF, [title])).questionId, 0);
      assert.deepEqual(yield* stages, { adopted: 4 });
    }),
  ),
);

it.effect("a full Bot can still test a new rule", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      yield* knows("shop", KNOWN);
      const id = yield* idea("shop", "asked_again");
      const { holdoutRun } = yield* rsi.evaluateImprovement({
        botThreadId: idOf("shop"),
        improvementId: id,
      });
      assert.isTrue(holdoutRun.passed, holdoutRun.summary);
    }),
  ),
);

it.effect("a card closes when a rule on it is tested again or the last one is decided", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      yield* idea("shop", "asked_again");
      yield* idea("site", "stale_facts");
      const titles = [lessonFor("asked_again").title, lessonFor("stale_facts").title];
      yield* rsi.askAboutRules(CHIEF, titles);
      yield* rsi.evaluateImprovement({
        botThreadId: idOf("shop"),
        improvementId: "imp-shop-asked_again",
      });
      assert.lengthOf(yield* openCards, 0);
      yield* rsi.reconcile();
      yield* rsi.askAboutRules(CHIEF, [titles[1]!]);
      assert.lengthOf(yield* openCards, 1);

      yield* rsi.decideImprovement({
        botThreadId: idOf("site"),
        improvementId: "imp-site-stale_facts",
        decision: "reject",
      });
      assert.lengthOf(yield* openCards, 0);
    }),
  ),
);

it.effect("a decision in the panel leaves the card open for the other rules on it", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      yield* idea("chief", "asked_again");
      yield* idea("site", "stale_facts");
      const { questionId } = yield* rsi.askAboutRules(CHIEF, [
        lessonFor("asked_again").title,
        lessonFor("stale_facts").title,
      ]);
      yield* rsi.decideImprovement({
        botThreadId: CHIEF,
        improvementId: "imp-chief-asked_again",
        decision: "reject",
      });
      assert.lengthOf(yield* openCards, 1);
      yield* answer(questionId, 0);
      assert.deepEqual(yield* stages, { adopted: 1, rejected: 1 });
    }),
  ),
);

it.effect("a new chief of staff takes over the rules on the old one's card", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      yield* idea("shop", "asked_again");
      const { title } = lessonFor("asked_again");
      yield* rsi.askAboutRules(CHIEF, [title]);
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at}
        WHERE thread_id = ${CHIEF}`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.botConfig.chief', json('true'))
        WHERE thread_id = ${idOf("desk")}`;
      yield* rsi.reconcile();
      assert.lengthOf(yield* openCards, 0);
      assert.isTrue(yield* report(1));
      yield* rsi.askAboutRules(idOf("desk"), [title]);
      assert.lengthOf(yield* openCards, 1);
    }),
  ),
);

it.effect("a card is only about learned rules, and other changes are named for the panel", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      yield* idea("shop", "asked_again");
      yield* oldCard("site", "stale_facts", "open");
      yield* sql`UPDATE nuko_rsi_improvements SET title = 'Raise the daily limit',
        change_payload_json = '{"dailyUsdBudget":20}', target_artifact = 'budget:dailyUsdBudget',
        domain = 'meta_rsi', risk_tier = 'protected_control' WHERE id = 'imp-site-stale_facts'`;
      yield* rsi.reconcile();
      assert.deepEqual(yield* stages, { verified: 2 });
      assert.lengthOf(yield* openCards, 0);
      const { title } = lessonFor("asked_again");
      const rules = yield* rsi.approvedRules();
      assert.deepEqual(
        rules?.map((rule) => rule.title),
        [title],
      );
      const refused = yield* rsi.askAboutRules(CHIEF, ["Raise the daily limit"]).pipe(Effect.flip);
      assert.include(refused.message, `These wait: "${title}".`);

      const archive = (at: string | null) =>
        sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at}
          WHERE thread_id = ${CHIEF}`;
      yield* archive(at);
      assert.isFalse(yield* reportApprovedRules(sql, rules, START));
      yield* archive(null);
      assert.isTrue(yield* reportApprovedRules(sql, rules, START));
      const [wake] = yield* sql<{ readonly text: string }>`SELECT text FROM nuko_bot_wakes`;
      assert.include(wake!.text, 'Not for that card: "Raise the daily limit" (Site).');

      yield* TestClock.setTime(START + 3_600_000);
      yield* answer((yield* rsi.askAboutRules(CHIEF, [title])).questionId, 1);
      assert.isFalse(yield* report(2));

      yield* sql`DELETE FROM nuko_rsi_loop_checks`;
      assert.isTrue(yield* report(2));
      const text = yield* lastWake;
      assert.include(text, 'Waiting in the panel: "Raise the daily limit" (Site).');
      assert.include(text, "do not post a card about them yourself");
      assert.notInclude(text, "ask_owner");
    }),
  ),
);

it.effect("the chief hears of every rule that waits, however old it is, and once", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      const chat = yield* NukoBotChat.NukoBotChat;
      const held = yield* idea("shop", "asked_again");
      yield* idea("site", "stale_facts");
      const approved = (yield* rsi.approvedRules())!;
      const room = approved.filter(({ ideas }) => ideas[0]!.id !== held);
      assert.isTrue(yield* reportApprovedRules(sql, room, START));
      assert.notInclude(yield* lastWake, lessonFor("asked_again").title);

      assert.isTrue(yield* report(1));
      assert.include(yield* lastWake, lessonFor("asked_again").title);
      assert.isFalse(yield* report(2));

      yield* TestClock.setTime(START + 2 * 86_400_000);
      const { questionId } = yield* rsi.askAboutRules(CHIEF, [lessonFor("asked_again").title]);
      assert.isFalse(yield* report(3));
      yield* chat.dismissQuestion({ threadId: CHIEF, questionId });
      yield* rsi.reconcile();
      assert.isTrue(yield* report(3));
      assert.include(yield* lastWake, lessonFor("asked_again").title);
      assert.include(yield* lastWake, lessonFor("stale_facts").title);
      assert.isFalse(yield* report(4));
    }),
  ),
);

it.effect("one card at a time, and none about a rule that just changed or an archived Bot", () =>
  run(
    Effect.gen(function* () {
      const rsi = yield* RsiService.RsiService;
      const sql = yield* SqlClient.SqlClient;
      yield* idea("shop", "asked_again");
      const ask = rsi.askAboutRules(CHIEF, [lessonFor("asked_again").title]);
      yield* sql`CREATE TRIGGER busy AFTER INSERT ON nuko_bot_questions BEGIN
        UPDATE nuko_rsi_improvements SET approval_revision = approval_revision + 1; END`;
      assert.include((yield* Effect.flip(ask)).message, "changed while the card was made");
      assert.lengthOf(yield* openCards, 0);
      yield* sql`DROP TRIGGER busy`;
      const { questionId } = yield* ask;
      yield* idea("site", "stale_facts");
      assert.isNull(yield* rsi.approvedRules());
      assert.isFalse(yield* reportApprovedRules(sql, null, START));
      yield* answer(questionId, 1);
      assert.lengthOf((yield* rsi.approvedRules())!, 1);
      assert.isTrue(yield* report(1));
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at}
        WHERE thread_id = ${idOf("site")}`;
      assert.lengthOf((yield* rsi.approvedRules())!, 0);
    }),
  ),
);
