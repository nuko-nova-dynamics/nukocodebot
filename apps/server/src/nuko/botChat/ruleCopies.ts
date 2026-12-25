import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import { cardRules } from "../constitution/lineage.ts";
import { activeConstitutionStore } from "../constitution/store.ts";
import { lineDiff, lines } from "../lineDiff.ts";
import type * as BotMemory from "../memory/BotMemory.ts";
import type { EngineName } from "../memory/engines.ts";
import { graphitiSaveEpisodeId, SHARED_GROUP, SHARED_SAYS } from "../memory/graphiti.ts";
import { hindsightDocumentId } from "../memory/hindsight.ts";
import { findSave, insertSave, type ProposalRow, type SaveRow } from "./store.ts";

export const nukoSharedRules = (added: ReadonlyArray<string>) => cardRules(added).rules;

const addedBy = (row: Pick<ProposalRow, "base_text" | "proposed_text">) =>
  lineDiff(lines(row.base_text), lines(row.proposed_text)).added;

const ruleProposalIndexReady = new WeakSet<SqlClient.SqlClient>();

const ensureRuleProposalIndex = (sql: SqlClient.SqlClient) =>
  ruleProposalIndexReady.has(sql)
    ? Effect.void
    : sql`
        CREATE INDEX IF NOT EXISTS nuko_memory_saves_rule_proposal
        ON nuko_memory_saves (rule_proposal_id)
        WHERE rule_proposal_id IS NOT NULL AND status != 'removed'
      `.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            ruleProposalIndexReady.add(sql);
          }),
        ),
        Effect.asVoid,
      );

export const ensureRuleCopies = Effect.fn("RuleCopies.ensure")(function* (
  sql: SqlClient.SqlClient,
  hindsightBank: string | undefined,
) {
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(nuko_memory_saves)`;
  if (columns.some(({ name }) => name === "rule_proposal_id")) {
    yield* ensureRuleProposalIndex(sql);
    return;
  }
  const hasTable = (table: string) =>
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`.pipe(
      Effect.map((rows) => rows.length > 0),
    );
  const recordCopyFromBeforeSaveIds = Effect.fnUntraced(function* (
    row: ProposalRow,
    inForce: ReadonlySet<string>,
  ) {
    const added = addedBy(row);
    const { rules: ofCard, asOneText } = cardRules(added);
    const rules = ofCard.filter((rule) => inForce.has(rule));
    if (rules.length === 0) return;
    const document =
      hindsightBank === undefined ? null : yield* hindsightDocumentId(hindsightBank, asOneText);
    const adopt = (saveId: string, destinations: ReadonlyArray<EngineName>) =>
      insertSave(sql, {
        save_id: saveId,
        bot_thread_id: row.bot_thread_id,
        created_at: row.decided_at ?? row.created_at,
        memory: "shared",
        text: rules.join("\n"),
        hindsight_bank: hindsightBank ?? null,
        destinations,
        knowledge_id: null,
        rule_proposal_id: row.proposal_id,
        hindsight_document: document,
      });
    yield* adopt(row.proposal_id, document === null ? [] : ["hindsight"]);
    if (yield* hasTable("nuko_rsi_knowledge")) {
      yield* sql`
        UPDATE nuko_rsi_knowledge
        SET evidence_json = replace(
          replace(evidence_json, '"bot-memory:shared"', json_quote(${row.proposal_id})),
          json_quote(${document ?? "bot-memory:shared"}), json_quote(${row.proposal_id})
        )
        WHERE bot_thread_id = ${row.bot_thread_id} AND claim = ${asOneText}
      `;
    }
    const body = ` ${SHARED_SAYS}${asOneText}`;
    const isThisCopy = sql`substr(body, -length(${body})) = ${body}`;
    const sent = (yield* hasTable("nuko_memory_episode_refs"))
      ? yield* sql<{ readonly id: string }>`
          WITH held AS (
            SELECT episode_id AS id FROM nuko_memory_content_hashes
            WHERE group_name = ${SHARED_GROUP} AND ${isThisCopy}
          )
          SELECT id FROM held
          UNION SELECT ref_episode_id FROM nuko_memory_episode_refs
          WHERE group_name = ${SHARED_GROUP} AND graphiti_episode_id IN (SELECT id FROM held)
        `
      : [];
    const waiting = (yield* hasTable("nuko_memory_outbox"))
      ? yield* sql<{ readonly id: string }>`
          SELECT id FROM (
            SELECT id, json_extract(item_json, '$.body') AS body FROM nuko_memory_outbox
            WHERE engine = 'Graphiti' AND key = ${SHARED_GROUP}
          ) WHERE ${isThisCopy}
        `
      : [];
    const idStart = graphitiSaveEpisodeId(ThreadId.make(row.bot_thread_id), "");
    for (const { id } of [...sent, ...waiting]) {
      const saveId = id.slice(idStart.length);
      const isAnotherSave = (yield* findSave(sql, saveId)) !== null;
      if (id.startsWith(idStart) && !isAnotherSave) yield* adopt(saveId, ["graphiti"]);
    }
  });
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`ALTER TABLE nuko_memory_saves ADD COLUMN rule_proposal_id TEXT`;
      yield* sql`ALTER TABLE nuko_memory_saves ADD COLUMN hindsight_document TEXT`;
      const applied = yield* sql<ProposalRow>`
        SELECT * FROM nuko_instruction_proposals
        WHERE for_all_bots = 1 AND status = 'applied' AND target = 'instructions'
      `;
      if (applied.length === 0 || !(yield* hasTable("nuko_attested_rules"))) return;
      const active = yield* sql<{ readonly text: string }>`
        SELECT text FROM nuko_attested_rules WHERE scope = 'shared' AND status = 'active'
      `;
      const inForce = new Set(active.map(({ text }) => text));
      yield* Effect.forEach(applied, (row) => recordCopyFromBeforeSaveIds(row, inForce), {
        discard: true,
      });
    }),
  );
  yield* ensureRuleProposalIndex(sql);
});

export const makeRuleCopies = <E>(options: {
  readonly sql: SqlClient.SqlClient;
  readonly memory: Option.Option<BotMemory.BotMemory["Service"]>;
  readonly hindsightBank: string | undefined;
  readonly destinations: ReadonlyArray<EngineName>;
  readonly removeSave: (row: SaveRow) => Effect.Effect<unknown, E>;
}) => {
  const { sql, memory, removeSave } = options;

  interface Copy {
    readonly saveId: string;
    readonly proposalId: string;
    readonly bot: ThreadId;
    readonly text: string;
  }
  const copyOf = (proposalId: string, bot: string, text: string, index: number): Copy => ({
    saveId: `${proposalId}-${index + 1}`,
    proposalId,
    bot: ThreadId.make(bot),
    text,
  });
  const record = Effect.fnUntraced(function* (copy: Copy) {
    yield* insertSave(sql, {
      save_id: copy.saveId,
      bot_thread_id: copy.bot,
      created_at: DateTime.formatIso(yield* DateTime.now),
      memory: "shared",
      text: copy.text,
      hindsight_bank: options.hindsightBank ?? null,
      destinations: options.destinations,
      knowledge_id: null,
      rule_proposal_id: copy.proposalId,
    });
  });
  const send = (bots: BotMemory.BotMemory["Service"], copy: Copy) =>
    bots.share(copy.bot, copy.text, copy.saveId, undefined, { durable: true });

  const share = Effect.fn("RuleCopies.share")(function* (row: ProposalRow) {
    const rules = nukoSharedRules(addedBy(row));
    if (rules.length === 0) return { saved: false, note: "The change adds no line to share." };
    if (Option.isNone(memory)) {
      return { saved: false, note: "Shared memory is not configured on this server." };
    }
    const copies = rules.map((text, index) =>
      copyOf(row.proposal_id, row.bot_thread_id, text, index),
    );
    const recordedEvenIfTheSaveFails = Effect.forEach(copies, record, { discard: true });
    yield* recordedEvenIfTheSaveFails;
    const results = yield* Effect.forEach(
      copies,
      (copy) => Effect.result(send(memory.value, copy)),
      { concurrency: "unbounded" },
    );
    let queued = false;
    for (const result of results) {
      if (result._tag === "Failure") return { saved: false, note: result.failure.message };
      queued ||= result.success.hindsightBank === undefined;
    }
    return queued
      ? { saved: true, note: "queued; Graphiti saves it in the background." }
      : { saved: true };
  });

  const replacementFor = Effect.fnUntraced(function* (copy: Copy) {
    const earlier = yield* sql<Pick<SaveRow, "save_id" | "bot_thread_id">>`
      SELECT save_id, bot_thread_id FROM nuko_memory_saves
      WHERE rule_proposal_id = ${copy.proposalId} AND text = ${copy.text}
    `;
    const sameBots = earlier.find(({ bot_thread_id }) => bot_thread_id === copy.bot);
    if (sameBots !== undefined) return { ...copy, saveId: sameBots.save_id };
    const another =
      earlier.length === 0 ? copy : { ...copy, saveId: `${copy.saveId}-${earlier.length}` };
    yield* record(another);
    return another;
  });
  const giveRulesInForceTheirOwnCopy = Effect.fnUntraced(function* (row: SaveRow) {
    const store = activeConstitutionStore();
    const rules = row.text.split("\n");
    const retired = rules.filter((rule) => !store.isAttestedSharedRule(rule));
    if (retired.length === rules.length) return;
    const bots = yield* Effect.fromOption(memory);
    const bot = yield* bots
      .activeBotInPlaceOf(ThreadId.make(row.bot_thread_id))
      .pipe(Effect.flatMap(Effect.fromNullishOr));
    const proposalId = row.rule_proposal_id ?? row.save_id;
    for (const [index, text] of rules.entries()) {
      if (retired.includes(text)) continue;
      yield* send(bots, yield* replacementFor(copyOf(proposalId, bot, text, index)));
    }
    yield* sql`
      UPDATE nuko_memory_saves SET text = ${retired.join("\n")}
      WHERE rule_proposal_id = ${proposalId} AND text = ${row.text}
    `;
  });

  const oneAtATime = Semaphore.makeUnsafe(1);
  const forgetRetired = Effect.gen(function* () {
    yield* ensureRuleProposalIndex(sql);
    const copies = yield* sql<Pick<SaveRow, "save_id" | "text">>`
      SELECT save_id, text FROM nuko_memory_saves
      WHERE rule_proposal_id IS NOT NULL AND status != 'removed'
    `.pipe(NodeSqliteClient.readOnly);
    const store = activeConstitutionStore();
    for (const copy of copies) {
      if (!copy.text.split("\n").some((rule) => store.isTombstonedRule(rule))) continue;
      const row = yield* findSave(sql, copy.save_id);
      if (
        row === null ||
        row.status === "removed" ||
        !row.text.split("\n").some((rule) => store.isTombstonedRule(rule))
      ) {
        continue;
      }
      yield* giveRulesInForceTheirOwnCopy(row).pipe(
        Effect.andThen(removeSave(row)),
        Effect.ignoreCause({ log: true }),
      );
    }
  }).pipe(
    oneAtATime.withPermits(1),
    Effect.ignoreCause({ log: true }),
    Effect.withSpan("RuleCopies.forgetRetired"),
  );

  return { share, forgetRetired };
};
