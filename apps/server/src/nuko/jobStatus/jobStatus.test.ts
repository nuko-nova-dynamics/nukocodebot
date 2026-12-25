import { assert, beforeEach, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoJobStatus } from "@t3tools/contracts/nuko/jobStatus";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { nukoJobStatusFromToolItem } from "@t3tools/shared/nuko/chatEvent";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import {
  bot,
  botRun,
  endsTurn,
  iso,
  linkedAt,
  MINUTE,
  other,
  provideSql,
  type Shell,
  sendMessage,
  settled,
  START,
  worker,
  workerRun,
  world,
  openWorkOf,
} from "../openWork/OpenWorkService.testkit.ts";
import { formatOwnerClockAndZone, formatOwnerTime } from "../dayReview/time.ts";
import { swapNukoOwner } from "../owner.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { fileWorker } from "./cardOrders.ts";
import { nameOrder } from "./orderName.ts";

const NAME = "Login keeps failing";

beforeEach(() => swapNukoOwner(TEST_OWNER));

interface Shown {
  readonly id: string;
  readonly ordinal: number;
  readonly status: NukoJobStatus;
  readonly text: string | undefined;
}

const readStatuses = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<{ readonly payload: string; readonly ordinal: number }>`
    SELECT payload_json AS payload, ordinal FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${bot} AND type = 'dynamic_tool' ORDER BY ordinal
  `;
  return rows.flatMap(({ payload, ordinal }): ReadonlyArray<Shown> => {
    const item = JSON.parse(payload);
    const status = nukoJobStatusFromToolItem(item);
    return status === undefined
      ? []
      : [{ id: item.id, ordinal, status, text: sentMessageFromToolItem(item) }];
  });
});

const named = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  environmentId = "",
) {
  yield* nameOrder(sql, bot, botRun, NAME);
  yield* fileWorker(sql, { botThreadId: bot, environmentId, threadId }, { order: botRun });
});

const states = (shown: ReadonlyArray<Shown>) =>
  shown.map(({ status }) => status.jobs.map(({ title, state }) => `${title}: ${state}`));

const link = (
  number: number,
  state: "open" | "merged",
  checksState?: "failing" | "passing",
  linkedAt = START,
) =>
  ({
    host: "github.com",
    repository: "acme/shop",
    number,
    url: `https://github.com/acme/shop/pull/${number}`,
    linkedAt: iso(linkedAt),
    source: "agent",
    stack: null,
    snapshot: {
      state,
      title: `Change ${number}`,
      headBranch: `change-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: iso(START),
      ...(checksState === undefined ? {} : { checksState }),
    },
  }) as unknown as NonNullable<Shell["pullRequests"]>[number];

it.effect("shows one message after five minutes that changes in place until the job is over", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        endsTurn(w);
        yield* TestClock.adjust(4 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(yield* readStatuses(sql), []);

        w.shells.get(worker)!.pullRequests = [
          link(1, "merged"),
          link(2, "open", "failing"),
          link(3, "merged", undefined, START - MINUTE),
        ];
        yield* TestClock.adjust(MINUTE);
        yield* service.sweep;
        const [first, ...rest] = yield* readStatuses(sql);
        assert.lengthOf(rest, 0);
        assert.deepStrictEqual(states([first!]), [[`${NAME}: running`]]);
        assert.strictEqual(first!.status.jobs[0]!.partsReady, 1);
        assert.strictEqual(first!.text, `**${NAME}:** Working. 1 part ready.`);

        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        const [ended] = yield* readStatuses(sql);
        assert.deepStrictEqual(states([ended!]), [[`${NAME}: ended`]]);
        assert.strictEqual(ended!.text, `**${NAME}:** Waiting for Nico. 1 part ready.`);
        assert.isDefined(ended!.status.jobs[0]!.newsAt);

        const [item] = openWorkOf(w.shells.get(bot));
        yield* service.close({ botThreadId: bot, id: item!.id, reason: "Told", by: "bot" });
        const last = yield* readStatuses(sql);
        assert.strictEqual(
          last[0]!.text,
          `**${NAME}:** Closed at ${formatOwnerClockAndZone(iso(START + 5 * MINUTE))}. 1 part ready.`,
        );
        yield* TestClock.adjust(30 * MINUTE);
        yield* service.sweep;
        assert.strictEqual((yield* readStatuses(sql))[0]!.text, "No open work right now.");
        assert.strictEqual(last[0]!.id, first!.id);

        const again = RunId.make("run-worker-again");
        w.runs.set(`${worker}:${again}`, { ordinal: 2, status: "running" });
        w.shells.get(worker)!.activeRunId = again;
        yield* service.onDomainEvent(sendMessage(bot, worker, again, "message-again"));
        yield* TestClock.adjust(6 * MINUTE);
        yield* service.sweep;
        const later = yield* readStatuses(sql);
        assert.deepStrictEqual(states(later), [[`${NAME}: running`]]);
        assert.strictEqual(later[0]!.id, first!.id);
      }),
    );
  }).pipe(provideSql),
);

it.effect("says when the Bot reported an order, by the record's own time", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        endsTurn(w);
        yield* TestClock.adjust(6 * MINUTE);
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        yield* TestClock.adjust(2 * MINUTE);
        const [item] = openWorkOf(w.shells.get(bot));
        const reportRun = RunId.make("run-bot-report");
        w.shells.get(bot)!.activeRunId = reportRun;
        w.starts.set(`${bot}:${reportRun}`, {
          text: "Open work update.",
          createdBy: "agent",
          creationSource: "server",
        });
        w.sent.set(`${bot}:${reportRun}`, [
          { text: "The login test is fixed.", at: START + 8 * MINUTE },
        ]);
        yield* service.markReported({
          botThreadId: bot,
          id: item!.id,
          callerRun: { id: reportRun, enteredAt: START },
        });
        yield* TestClock.adjust(3 * MINUTE);
        yield* service.sweep;
        const [shown] = yield* readStatuses(sql);
        assert.deepStrictEqual(states([shown!]), [[`${NAME}: reported`]]);
        assert.strictEqual(
          shown!.text,
          `**${NAME}:** Reported at ${formatOwnerClockAndZone(iso(START + 8 * MINUTE))}.`,
        );
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "running" });
        w.shells.get(bot)!.activeRunId = botRun;
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: reported`]]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("never notifies, marks unread or becomes the chat's latest line", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
      }),
    );
    assert.lengthOf(yield* readStatuses(sql), 1);
    assert.deepStrictEqual(w.messaged, []);
    const staged = yield* sql`
      SELECT name FROM sqlite_master WHERE name = 'nuko_user_delivery_outbox'
    `;
    if (staged.length > 0)
      assert.lengthOf(
        yield* sql`SELECT 1 FROM nuko_user_delivery_outbox WHERE kind = 'send_to_user'`,
        0,
      );
  }).pipe(provideSql),
);

it.effect("a restart neither loses nor doubles it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
      }),
    );
    const [before] = yield* readStatuses(sql);
    yield* sql`UPDATE nuko_job_status SET jobs_json = '[]'`;
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.sweep;
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "failed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun, "failed"));
        const [item] = openWorkOf(w.shells.get(bot));
        yield* service.close({ botThreadId: bot, id: item!.id, reason: "Gave up", by: "owner" });
      }),
    );
    const after = yield* readStatuses(sql);
    assert.deepStrictEqual(states(after), [[`${NAME}: closed`]]);
    assert.strictEqual(after[0]!.id, before!.id);
  }).pipe(provideSql),
);

it.effect("leaves out work the owner did not order, and work ordered off the record", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const own = ThreadId.make("thread-own-idea");
    const ownRun = RunId.make("run-own-idea");
    const wakeRun = RunId.make("run-wake");
    const w = world();
    yield* TestClock.setTime(START);
    yield* addMemoryControlRule(
      { botThreadId: other, mode: "incognito", createdBy: "owner", createdAtMs: START },
      sql,
    );
    yield* w.start((service) =>
      Effect.gen(function* () {
        w.shells.get(bot)!.activeRunId = wakeRun;
        w.wakeRuns.add(wakeRun);
        w.shells.set(own, {
          ...w.shells.get(worker)!,
          id: own,
          title: "Tidy up",
          activeRunId: ownRun,
        });
        w.runs.set(`${own}:${ownRun}`, { ordinal: 1, status: "running" });
        yield* service.onDomainEvent(sendMessage(bot, own, ownRun, "message-own"));
        const asked = RunId.make("run-asked");
        w.shells.get(other)!.activeRunId = asked;
        w.starts.set(`${other}:${asked}`, {
          text: "Fix the login test",
          createdBy: "user",
          creationSource: "web",
        });
        yield* service.onDomainEvent(sendMessage(other, worker, workerRun));
        yield* TestClock.adjust(10 * MINUTE);
        yield* service.sweep;
        assert.lengthOf(openWorkOf(w.shells.get(bot)), 1);
        assert.lengthOf(openWorkOf(w.shells.get(other)), 1);
      }),
    );
    const posted = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_turn_items WHERE type = 'dynamic_tool'
    `;
    assert.lengthOf(posted, 0);
  }).pipe(provideSql),
);

it.effect("an order and its name leave the card once its message is marked private", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: running`]]);
        yield* addMemoryControlRule(
          {
            botThreadId: bot,
            mode: "withhold",
            excludedMessageIds: [`start-${botRun}`],
            createdBy: "owner",
            createdAtMs: START + 5 * MINUTE,
          },
          sql,
        );
        yield* TestClock.adjust(MINUTE);
        yield* service.sweep;
        const shown = yield* readStatuses(sql);
        assert.lengthOf(shown, 1);
        assert.notInclude(JSON.stringify(shown), NAME);
      }),
    );
  }).pipe(provideSql, Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest))),
);

it.effect("private work under a public order's name changes nothing on the card", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    const { environmentId } = linkedAt;
    const secret = RunId.make("run-private");
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        endsTurn(w);
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));

        w.runs.set(`${bot}:${secret}`, { ordinal: 2, status: "completed" });
        w.starts.set(`${bot}:${secret}`, {
          text: "Off the record: look into my own login",
          createdBy: "user",
          creationSource: "web",
        });
        yield* service.linkedOpened({
          ...linkedAt,
          title: "My own login",
          machine: "vps",
          kind: "assignment",
          callerRun: { id: secret, enteredAt: START },
        });
        yield* fileWorker(
          sql,
          { botThreadId: bot, environmentId, threadId: worker },
          { order: botRun, given: secret },
        );
        yield* TestClock.adjust(6 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: ended`]]);

        const again = RunId.make("run-worker-private");
        w.runs.set(`${bot}:${secret}`, { ordinal: 2, status: "running" });
        w.shells.get(bot)!.activeRunId = secret;
        w.runs.set(`${worker}:${again}`, { ordinal: 2, status: "running" });
        w.shells.get(worker)!.activeRunId = again;
        yield* service.onDomainEvent(sendMessage(bot, worker, again, "message-private"));
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[]]);
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "a private word in a turn that went on, and news of private work, stay off the card",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const w = world();
      const hidden = ThreadId.make("thread-private");
      const secret = RunId.make("run-private");
      const news = RunId.make("run-news");
      const wentOn = RunId.make("run-went-on");
      const again = RunId.make("run-worker-again");
      const words = { role: "user" as const, at: START };
      yield* TestClock.setTime(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
          yield* named(sql, worker);
          endsTurn(w);
          w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
          w.shells.get(worker)!.activeRunId = null;
          yield* service.onMilestone(settled(worker, workerRun));

          w.runs.set(`${bot}:${secret}`, { ordinal: 2, status: "completed" });
          w.starts.set(`${bot}:${secret}`, {
            text: "Off the record: look into my own login",
            createdBy: "user",
            creationSource: "web",
          });
          const place = { botThreadId: bot, environmentId: "", threadId: hidden };
          yield* fileWorker(sql, place, { order: botRun, given: secret });
          w.runs.set(`${bot}:${news}`, { ordinal: 3, status: "running" });
          w.runUserMessages.set(`${bot}:${news}`, [
            {
              ...words,
              id: MessageId.make("message-news"),
              text: "I looked into it.",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: hidden,
            },
          ]);
          w.shells.get(bot)!.activeRunId = news;
          yield* TestClock.adjust(6 * MINUTE);
          yield* service.sweep;
          assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: ended`]]);

          w.runs.set(`${bot}:${news}`, { ordinal: 3, status: "completed" });
          w.continuations.set(botRun, wentOn);
          w.runs.set(`${bot}:${wentOn}`, {
            ordinal: 4,
            status: "running",
            restartContinuationOfRunId: botRun,
          });
          w.starts.set(`${bot}:${wentOn}`, {
            text: "Go on.",
            createdBy: "agent",
            creationSource: "server",
          });
          w.runUserMessages.set(`${bot}:${wentOn}`, [
            {
              ...words,
              id: MessageId.make("message-joined"),
              text: "Off the record: also look into my own login",
              createdBy: "user",
              creationSource: "web",
            },
          ]);
          w.shells.get(bot)!.activeRunId = wentOn;
          w.runs.set(`${worker}:${again}`, { ordinal: 2, status: "running" });
          w.shells.get(worker)!.activeRunId = again;
          yield* service.onDomainEvent(sendMessage(bot, worker, again, "message-again"));
          yield* service.sweep;
          assert.deepStrictEqual(states(yield* readStatuses(sql)), [[]]);
        }),
      );
    }).pipe(provideSql),
);

it.effect("shows every order in the text, also when there are many", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    const { environmentId, runId } = linkedAt;
    const names = ["One", "Two", "Three", "Four", "Five", "Six"];
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        for (const name of names) {
          const place = { botThreadId: bot, environmentId, threadId: ThreadId.make(name) };
          const callerRun = { id: botRun, enteredAt: START };
          const kind = "assignment";
          yield* service.linkedOpened({
            ...place,
            runId,
            title: name,
            machine: "vps",
            kind,
            callerRun,
          });
          yield* nameOrder(sql, bot, `${botRun}#${name}`, name);
          yield* fileWorker(sql, place, { order: `${botRun}#${name}` });
        }
        yield* TestClock.adjust(6 * MINUTE);
        yield* service.sweep;
        const [shown] = yield* readStatuses(sql);
        assert.sameMembers(
          shown!.text!.split("\n\n"),
          names.map((name) => `**${name}:** Working.`),
        );
      }),
    );
  }).pipe(provideSql),
);

it.effect("shows one block for an order, however many workers it took", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    const second = ThreadId.make("thread-second-worker");
    const secondRun = RunId.make("run-second-worker");
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        w.shells.set(second, {
          ...w.shells.get(worker)!,
          id: second,
          title: "Review the login fix",
          activeRunId: secondRun,
        });
        w.runs.set(`${second}:${secondRun}`, { ordinal: 1, status: "running" });
        yield* TestClock.adjust(MINUTE);
        yield* service.onDomainEvent(sendMessage(bot, second, secondRun, "message-second"));
        yield* named(sql, second);
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: running`]]);

        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        const ended = openWorkOf(w.shells.get(bot)).find((item) => item.threadId === worker);
        yield* service.close({ botThreadId: bot, id: ended!.id, reason: "Told", by: "bot" });
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: running`]]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("says Working while the Bot's own turn about the order runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        yield* TestClock.adjust(5 * MINUTE);
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.sweep;
        yield* service.onMilestone(settled(worker, workerRun));
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: running`]]);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(bot)!.activeRunId = null;
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: ended`]]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("compacting an idle worker is not news", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const upkeep = RunId.make("run-upkeep");
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        endsTurn(w);
        const item = (type: string, at: number, runId = upkeep, more = {}) =>
          service.onDomainEvent({
            type: "turn-item.updated",
            threadId: worker,
            payload: { type, runId, updatedAt: DateTime.makeUnsafe(at), ...more },
          } as unknown as OrchestrationV2DomainEvent);
        yield* item("assistant_message", START + MINUTE, workerRun);
        yield* TestClock.adjust(58 * MINUTE);
        yield* item("user_message", START + 58 * MINUTE, upkeep, {
          idleCompaction: "beforeCacheExpires",
        });
        yield* item("compaction", START + 58 * MINUTE);
        yield* item("assistant_message", START + 58 * MINUTE);
        yield* service.sweep;
        const [shown] = yield* readStatuses(sql);
        assert.strictEqual(shown!.status.jobs[0]!.state, "quiet");
        assert.strictEqual(shown!.status.jobs[0]!.newsAt, iso(START + MINUTE));
      }),
    );
  }).pipe(provideSql),
);

it.effect("moves under the newest message when the chat goes on", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const asks = RunId.make("run-asks-again");
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        const [first] = yield* readStatuses(sql);

        yield* TestClock.adjust(MINUTE);
        w.runs.set(`${bot}:${asks}`, { ordinal: 2, status: "running" });
        w.starts.set(`${bot}:${asks}`, {
          text: "How is it going?",
          createdBy: "user",
          creationSource: "web",
        });
        w.shells.get(bot)!.activeRunId = asks;
        w.shells.get(bot)!.botConfig!.chatLine = { at: iso(START + 6 * MINUTE) };
        yield* service.sweep;

        const moved = yield* readStatuses(sql);
        assert.deepStrictEqual(
          moved.map(({ id }) => id),
          [first!.id],
        );
        const [question] = yield* sql<{ readonly ordinal: number }>`
          SELECT ordinal FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${bot} AND run_id = ${asks} AND type = 'user_message'
        `;
        assert.isAbove(moved[0]!.ordinal, question!.ordinal);
        assert.isBelow(first!.ordinal, question!.ordinal);
      }),
    );
  }).pipe(provideSql),
);

it.effect("shows no order without a name from the Bot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(yield* readStatuses(sql), []);
      }),
    );
  }).pipe(provideSql),
);

it.effect("shows work that ended unreported, also when the card starts only then", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        endsTurn(w);
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: ended`]]);
      }),
    );
  }).pipe(provideSql),
);

it.effect(
  "a worker on another machine that waits for checks is not working, and its parts count",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const w = world();
      yield* TestClock.setTime(START);
      yield* w.start((service) =>
        Effect.gen(function* () {
          yield* service.linkedOpened({
            ...linkedAt,
            title: "Audit",
            machine: "remote",
            kind: "assignment",
            callerRun: { id: botRun, enteredAt: START },
          });
          yield* named(sql, worker, linkedAt.environmentId);
          endsTurn(w);
          yield* TestClock.adjust(5 * MINUTE);
          yield* service.linkedRead({
            ...linkedAt,
            title: "Audit",
            activityAtMs: START + 5 * MINUTE,
            waitingForInput: false,
            waitsOnChecks: true,
            lastTurnEndedAt: iso(START),
            merged: [
              { url: "https://github.com/acme/shop/pull/1", linkedAt: iso(START + MINUTE) },
              { url: "https://github.com/acme/shop/pull/2", linkedAt: iso(START - MINUTE) },
            ],
          });
          const [shown] = yield* readStatuses(sql);
          assert.deepStrictEqual(states([shown!]), [[`${NAME}: waiting`]]);
          assert.strictEqual(shown!.status.jobs[0]!.newsAt, iso(START));
          assert.strictEqual(
            shown!.text,
            `**${NAME}:** Nothing running since ${formatOwnerTime(iso(START))}. 1 part ready.`,
          );
        }),
      );
    }).pipe(provideSql),
);

it.effect("counts only parts from after the owner gave the order", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const asks = RunId.make("run-later-order");
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        w.shells.get(worker)!.pullRequests = [
          link(1, "merged", undefined, START + MINUTE),
          link(2, "merged", undefined, START + 9 * MINUTE),
        ];
        yield* TestClock.adjust(6 * MINUTE);
        w.runs.set(`${bot}:${botRun}`, { ordinal: 1, status: "completed" });
        w.runs.set(`${bot}:${asks}`, { ordinal: 2, status: "running" });
        w.starts.set(`${bot}:${asks}`, {
          text: "Now every screen",
          createdBy: "user",
          creationSource: "web",
        });
        w.shells.get(bot)!.activeRunId = asks;
        yield* service.sweep;
        yield* nameOrder(sql, bot, asks, NAME);
        yield* fileWorker(
          sql,
          { botThreadId: bot, environmentId: "", threadId: worker },
          { order: asks },
        );
        yield* TestClock.adjust(6 * MINUTE);
        yield* service.sweep;
        const [shown] = yield* readStatuses(sql);
        assert.strictEqual(shown!.status.jobs[0]!.partsReady, 1);
      }),
    );
  }).pipe(provideSql),
);

it.effect("the card a strict reader sent back, as it has to be", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (minutes: number) => START + minutes * MINUTE;
    const w = world();
    const { environmentId, runId } = linkedAt;
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        const launch = Effect.fnUntraced(function* (title: string, order: string | null) {
          const place = { botThreadId: bot, environmentId, threadId: ThreadId.make(title) };
          const callerRun = { id: botRun, enteredAt: START };
          const kind = "assignment";
          yield* service.linkedOpened({ ...place, runId, title, machine: "vps", kind, callerRun });
          yield* fileWorker(sql, place, { order });
          return { ...place, runId, title };
        });
        yield* nameOrder(sql, bot, botRun, "New design for every screen");
        yield* nameOrder(sql, bot, `${botRun}#2`, "A better flow");
        yield* nameOrder(sql, bot, `${botRun}#3`, "New ideas");
        const menu = yield* launch("menu", botRun);
        const gifts = yield* launch("gifts", botRun);
        const flow = yield* launch("flow", `${botRun}#2`);
        const unnamed = yield* launch("unnamed", null);
        const ideas = yield* launch("ideas", `${botRun}#3`);
        endsTurn(w);

        yield* TestClock.adjust(200 * MINUTE);
        for (const place of [gifts, flow, unnamed])
          yield* service.linkedEnded({ ...place, outcome: "completed" });
        for (const { id, threadId } of openWorkOf(w.shells.get(bot)))
          if (threadId === flow.threadId || threadId === gifts.threadId)
            yield* service.close({ botThreadId: bot, id, reason: "Told", by: "bot" });

        yield* TestClock.adjust(90 * MINUTE);
        const now = { activityAtMs: at(290), waitingForInput: false };
        const merged = [{ url: "https://github.com/acme/shop/pull/1", linkedAt: iso(at(9)) }];
        const lastTurnEndedAt = iso(at(60));
        yield* service.linkedRead({ ...ideas, ...now });
        yield* service.linkedRead({
          ...menu,
          ...now,
          waitsOnChecks: true,
          lastTurnEndedAt,
          merged,
        });
        yield* service.sweep;

        const [shown] = yield* readStatuses(sql);
        const since = formatOwnerTime(iso(at(200)));
        assert.sameMembers(shown!.text!.split("\n\n"), [
          `**New design for every screen:** Nothing running since ${since}. 1 part ready.`,
          "**New ideas:** Working.",
        ]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("an ended worker that someone else woke is working, not waiting for the Bot", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const woken = RunId.make("run-woken");
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        endsTurn(w);
        w.runs.set(`${worker}:${workerRun}`, { ordinal: 1, status: "completed" });
        w.shells.get(worker)!.activeRunId = null;
        yield* service.onMilestone(settled(worker, workerRun));
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: ended`]]);
        const line = iso(START + 6 * MINUTE);
        w.runs.set(`${worker}:${woken}`, { ordinal: 2, status: "running" });
        w.shells.get(worker)!.activeRunId = woken;
        w.shells.get(bot)!.botConfig!.chatLine = { at: line };
        yield* service.onDomainEvent({
          type: "thread.metadata-updated",
          threadId: bot,
          payload: { botConfig: { chatLine: { at: line } } },
        } as unknown as OrchestrationV2DomainEvent);
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: running`]]);
      }),
    );
  }).pipe(provideSql),
);

it.effect("a pause between turns is still working for five minutes, then says since when", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        const place = { ...linkedAt, title: "Audit" };
        const callerRun = { id: botRun, enteredAt: START };
        yield* service.linkedOpened({ ...place, machine: "vps", kind: "assignment", callerRun });
        yield* named(sql, worker, linkedAt.environmentId);
        endsTurn(w);
        yield* TestClock.adjust(10 * MINUTE);
        const lastTurnEndedAt = iso(START + 9 * MINUTE);
        yield* service.linkedRead({
          ...place,
          activityAtMs: START + 10 * MINUTE,
          waitingForInput: false,
          waitsOnChecks: true,
          lastTurnEndedAt,
        });
        assert.deepStrictEqual(states(yield* readStatuses(sql)), [[`${NAME}: running`]]);
        yield* TestClock.adjust(4 * MINUTE);
        yield* service.sweep;
        const [shown] = yield* readStatuses(sql);
        assert.deepStrictEqual(states([shown!]), [[`${NAME}: waiting`]]);
        assert.strictEqual(shown!.status.jobs[0]!.newsAt, lastTurnEndedAt);
      }),
    );
  }).pipe(provideSql),
);

it.effect("the switch takes the card away while the server runs, and brings it back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const w = world();
    yield* TestClock.setTime(START);
    yield* w.start((service) =>
      Effect.gen(function* () {
        const settings = Option.getOrThrow(yield* Effect.serviceOption(ServerSettingsService));
        yield* service.onDomainEvent(sendMessage(bot, worker, workerRun));
        yield* named(sql, worker);
        yield* TestClock.adjust(5 * MINUTE);
        yield* service.sweep;
        yield* settings.updateSettings({ nukoStatusCard: false });
        yield* service.sweep;
        const [off] = yield* readStatuses(sql);
        assert.strictEqual(off!.text, "The status card is switched off.");
        assert.lengthOf(off!.status.jobs, 0);
        yield* settings.updateSettings({ nukoStatusCard: true });
        yield* service.sweep;
        const on = yield* readStatuses(sql);
        assert.deepStrictEqual(states(on), [[`${NAME}: running`]]);
        assert.strictEqual(on[0]!.id, off!.id);
      }),
    );
  }).pipe(provideSql),
);
