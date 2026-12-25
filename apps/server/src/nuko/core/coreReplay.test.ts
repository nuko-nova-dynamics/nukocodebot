import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type Flow,
  printed,
  replay,
  type Report,
} from "../../../../../scripts/nuko/core-replay.ts";
import { type OwnerCore, ownerCore } from "../../../../../scripts/nuko/core-replay-owner.ts";
import { hasMachine } from "../../../../../scripts/nuko/core-replay-rows.ts";
import type { Explain, FlowReport } from "../../../../../scripts/nuko/core-replay-tally.ts";
import type { Step } from "../../../testkit/story/Step.ts";
import type { CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";
import { Provider, Story, type Steps, Thread } from "../../../testkit/story/Story.ts";
import {
  answers,
  createsBots,
  linkedTurnEnds,
  messagesBot,
  ownerStarts,
  QUEUE,
} from "../regression/bot-messaging/ownerChat.testkit.ts";

const MARKER = "ZEBRAFINCH";
const bot = Thread.ref(`bot-guide-${MARKER}`);
const other = Thread.ref("bot-studio");
const third = Thread.ref("bot-print");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const storyOf = (
  options: { readonly name: string; readonly nukoCoreDecidesBotTurns?: boolean },
  ...steps: ReadonlyArray<Nested>
) =>
  Story.make({
    name: options.name,
    settings: { nukoCoreDecidesBotTurns: options.nukoCoreDecidesBotTurns ?? true },
    openEnded: true,
    continueThreadsAfterServerUpdate: true,
    providers: { codex: { reportsSteerAcceptance: true } },
  })(
    ...flat([
      createsBots(bot, other),
      linkedTurnEnds(other, "OTHER_DONE"),
      Story.turnStarts(other, /OTHER_DONE/),
      steps,
    ]),
  );

const story = (name: string, ...steps: ReadonlyArray<Nested>) => storyOf({ name }, ...steps);

const later = Story.advance("20 seconds");
const inTheRows = <E>(
  what: string,
  change: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, E>,
) => Story.perform(what, Effect.flatMap(SqlClient.SqlClient, change));
const newsOf = (source: OrchestrationV2Notification["source"], text: string) =>
  Story.when(
    Thread.queue(bot, `${text} ${MARKER}`, {
      createdBy: "agent",
      creationSource: "server",
      notification: { source, outcome: "completed", summary: MARKER },
    }),
  );
const ownerTaps = (text: string) => {
  const { build, ...sends } = Thread.send(bot, `${text} ${MARKER}`, { deliveryIntent: "auto" });
  return Story.when({
    ...sends,
    peerId: undefined,
    build: (context, thread) =>
      Effect.map((build as CommandBuilder["build"])(context, thread, thread), (command) => ({
        ...command,
        messageId: MessageId.make("nuko-question-answer:poster:1"),
      })) as ReturnType<CommandBuilder["build"]>,
  });
};
const ownerSends = (text: string) =>
  Story.when(Thread.send(bot, `${text} ${MARKER}`, { deliveryIntent: "auto" }));
const botSends = (text: string) => messagesBot(other, bot, `${text} ${MARKER}`, QUEUE);
const joins = (text: RegExp, thread = bot) => [
  Story.call(Provider.steerTurn, { threadId: thread, text }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
];
const starts = (text: RegExp) => Story.turnStarts(bot, text);

const aGoodDay = [
  ownerSends("Check the deploy"),
  starts(/Check the deploy/),
  later,
  botSends("ONE"),
  later,
  ownerSends("And the poster?"),
  joins(/And the poster/),
  later,
  answers(bot, `Both done ${MARKER}`),
  starts(/ONE/),
  later,
  botSends("TWO"),
  later,
  answers(bot, `One done ${MARKER}`),
  starts(/TWO/),
  later,
];

const restarts = [
  Story.perform(
    "a new server run is on record",
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`
        INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        SELECT 'event-log-run:next', 1, MAX(sequence), MAX(occurred_at) FROM orchestration_events
      `,
    ),
  ),
  Story.reconcile("startup", { abortInFlightCalls: true }),
  later,
];

const replayed = (
  check: (report: Report, again: (explain: Explain, core?: OwnerCore) => Report) => void,
  flow: Flow = "owner",
) =>
  Story.perform(
    "the replay reads a copy",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = yield* fs.makeTempDirectoryScoped();
      const db = path.join(folder, "copy.sqlite");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`VACUUM INTO ${db}`;
      const now = yield* Clock.currentTimeMillis;
      const run = (explain?: Explain, core?: OwnerCore) =>
        replay({ db, now, flows: [flow], explain, ...(core === undefined ? {} : { core }) });
      check(run(), run);
      assert.deepEqual(yield* fs.readDirectory(folder), ["copy.sqlite"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

const partsOf = ({ flows }: Report, flow: Flow = "owner") => {
  assert.isArray(flows[flow]);
  return flows[flow] as ReadonlyArray<FlowReport>;
};
const exact = (report: Report) => partsOf(report)[0]!;
const older = (report: Report) => partsOf(report)[1]!;
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const said = (report: Report) => `${printed(report)}\n${encode(report)}`;

const whenBuilt = (machine: string) => it.effect.skipIf(!hasMachine(machine));

describe("the replay of recorded events through the core", () => {
  it.effect(
    "finds every decision equal on a day the server was right, and says no word of it",
    () =>
      story(
        "right",
        aGoodDay,
        replayed((report) => {
          const found = exact(report);
          assert.deepEqual(found.differences, []);
          assert.isAtLeast(found.byEvent["Arrives Owner"]?.equal ?? 0, 2);
          assert.isAtLeast(found.byEvent["Arrives Other"]?.equal ?? 0, 2);
          assert.isAtLeast(found.byEvent["Ended Completed"]?.equal ?? 0, 2);
          assert.notInclude(said(report), MARKER);
          assert.notMatch(said(report), /bot-guide|bot-studio|run:|message:|thread:/u);
        }),
      ),
  );

  it.effect("compares what a restart does with the cut turn and with the line", () =>
    story(
      "restarted",
      ownerSends("Check the deploy"),
      starts(/Check the deploy/),
      later,
      botSends("ONE"),
      later,
      restarts,
      starts(/Continue where you left off/),
      later,
      inTheRows("the server started once more before the cut turn went on", (sql) =>
        Effect.andThen(
          sql`
              INSERT INTO orchestration_v2_projection_metadata
                (projection_name, schema_version, last_sequence, updated_at)
              SELECT 'event-log-run:again', 1, MAX(sequence), MAX(occurred_at)
              FROM orchestration_events
              WHERE event_type = 'run.updated'
                AND json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
            `,
          sql`
              UPDATE orchestration_v2_effect_outbox SET created_at = (
                SELECT strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '-1 second')
                FROM orchestration_v2_projection_metadata
                WHERE projection_name = 'event-log-run:again'
              )
              WHERE effect_type = 'provider-runtime.continue'
            `,
        ),
      ),
      replayed((report, again) => {
        const keepsThePlan: OwnerCore = (input) =>
          input.event.kind === "Restarted" && input.state.turn === "Resuming"
            ? { state: input.state, waits: false, actions: [] }
            : ownerCore(input);
        for (const found of [exact(report), exact(again({}, keepsThePlan))]) {
          assert.deepEqual(found.differences, []);
          assert.deepEqual(found.byEvent.Restarted, { compared: 2, equal: 2 });
        }
      }),
    ),
  );

  it.effect("takes a turn as over once its files are saved, as the server does", () =>
    story(
      "saving",
      ownerSends("Check the deploy"),
      starts(/Check the deploy/),
      later,
      Story.when(Thread.queue(bot, `ONE ${MARKER}`)),
      later,
      answers(bot, `Deployed ${MARKER}`),
      starts(/ONE/),
      later,
      botSends("TWO"),
      later,
      botSends("THREE"),
      later,
      inTheRows("saving the first turn's files took until after the two messages", (sql) =>
        Effect.gen(function* () {
          const saved = sql`
            SELECT MIN(sequence) FROM orchestration_events
            WHERE command_id LIKE 'command:effect:checkpoint.capture:%'
              AND stream_id = (
                SELECT stream_id FROM orchestration_events
                WHERE json_extract(payload_json, '$.text') LIKE 'TWO%' LIMIT 1
              )
          `;
          yield* sql`
            UPDATE orchestration_events SET sequence = sequence + 1000000
            WHERE sequence >= (${saved}) AND (command_id IS NULL OR command_id NOT IN (
              SELECT command_id FROM orchestration_events
              WHERE event_type = 'message.updated' AND command_id IS NOT NULL
                AND (json_extract(payload_json, '$.text') LIKE 'TWO%'
                  OR json_extract(payload_json, '$.text') LIKE 'THREE%')
            ))
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_metadata
              (projection_name, schema_version, last_sequence, updated_at)
            SELECT 'event-log-run:next', 1, MAX(sequence), MAX(occurred_at)
            FROM orchestration_events WHERE sequence < 1000000
          `;
        }),
      ),
      replayed((report) => {
        const found = exact(report);
        assert.deepEqual(found.differences, []);
        assert.deepEqual(found.byEvent["Arrives Other"], { compared: 3, equal: 3 });
        assert.deepEqual(found.byEvent["Ended Completed"], { compared: 1, equal: 1 });
        assert.deepEqual(found.byEvent.Restarted, { compared: 1, equal: 1 });
      }),
    ),
  );

  it.effect("takes several messages in one turn as started together", () =>
    storyOf(
      { name: "together", nukoCoreDecidesBotTurns: false },
      ownerSends("Check the deploy"),
      starts(/Check the deploy/),
      later,
      botSends("ONE"),
      later,
      botSends("TWO"),
      later,
      answers(bot, `Deployed ${MARKER}`),
      starts(/ONE[^]*TWO/),
      later,
      replayed((report) => {
        const found = exact(report);
        assert.deepEqual(found.differences, []);
        assert.deepEqual(found.byEvent["Ended Completed"], { compared: 1, equal: 1 });
      }),
    ),
  );

  it.effect("knows the turn that ended, however many newer messages wait", () =>
    story(
      "long-line",
      ownerSends("Check the deploy"),
      starts(/Check the deploy/),
      Array.from({ length: 30 }, (_, index) => botSends(`WAITS ${index}.`)),
      answers(bot, `Deployed ${MARKER}`),
      starts(/WAITS 0\./),
      later,
      replayed((report) => {
        const found = exact(report);
        assert.deepEqual(found.differences, []);
        assert.deepEqual(found.byEvent["Ended Completed"], { compared: 1, equal: 1 });
      }),
    ),
  );

  it.effect("reads an answer parked for a starting turn as one that asked to join", () =>
    storyOf(
      { name: "parked", nukoCoreDecidesBotTurns: false },
      ownerSends("Check the deploy"),
      messagesBot(other, bot, `ONE ${MARKER}`, "steer"),
      starts(/Check the deploy/),
      joins(/ONE/),
      later,
      inTheRows(
        "an older server stored it as queued on purpose, without what it waits for",
        (sql) => sql`
          UPDATE orchestration_events
          SET payload_json = json_set(json_remove(payload_json, '$.nukoWaitsFor'),
            '$.explicitQueue', json('true'))
          WHERE event_type LIKE 'run.%'
            AND json_extract(payload_json, '$.steerWhenReadyRunId') IS NOT NULL
        `,
      ),
      replayed((report) => {
        const found = exact(report);
        assert.deepEqual(found.differences, []);
        assert.deepEqual(found.byEvent.Runs, { compared: 2, equal: 2 });
      }),
    ),
  );

  it.effect("judges the days whose events are pruned from the rows, and says so", () =>
    story(
      "older",
      aGoodDay,
      inTheRows(
        "the first turn took 8 seconds to open, as a turn with its own context",
        (sql) => sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.freshContext', json('true'), '$.startedAt',
            strftime('%Y-%m-%dT%H:%M:%fZ', json_extract(payload_json, '$.startedAt'), '+8 seconds'))
          WHERE ordinal = 1
        `,
      ),
      Story.perform(
        "the log is pruned",
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.andThen(
            sql`
              INSERT INTO orchestration_v2_projection_metadata
                (projection_name, schema_version, last_sequence, updated_at)
              SELECT 'event-log-pruned-through', 1, MAX(sequence), MAX(occurred_at)
              FROM orchestration_events
            `,
            sql`DELETE FROM orchestration_events`,
          ),
        ),
      ),
      replayed((report) => {
        assert.strictEqual(exact(report).compared, 0);
        assert.strictEqual(report.exactHours, 0);
        assert.include(older(report), { basis: "rows", compared: 2, equal: 2 });
      }),
    ),
  );

  it.effect("takes a launch result that joined a turn and was read as read", () =>
    story(
      "read-news",
      ownerSends("Check the deploy"),
      starts(/Check the deploy/),
      later,
      newsOf({ kind: "system", launchedThreadId: other }, "ONE"),
      joins(/ONE/),
      later,
      answers(bot, `Done ${MARKER}`),
      later,
      replayed((report) => {
        const found = exact(report);
        assert.deepEqual(found.differences, []);
        assert.deepEqual(found.byEvent["Arrives Other"], { compared: 2, equal: 2 });
      }),
    ),
  );

  it.effect("labels what the core does on purpose with news, cards and messages that wait", () =>
    storyOf(
      { name: "on-purpose", nukoCoreDecidesBotTurns: false },
      botSends("ONE"),
      starts(/ONE/),
      later,
      botSends("TWO"),
      later,
      newsOf({ kind: "command" }, "THREE"),
      later,
      ownerTaps("Print the poster"),
      later,
      inTheRows(
        "the log says that the second message asked to join",
        (sql) => sql`
          UPDATE orchestration_events
          SET payload_json = json_set(json_remove(payload_json, '$.explicitQueue'),
            '$.nukoWaitsFor', 'other')
          WHERE event_type LIKE 'run.%' AND json_extract(payload_json, '$.userMessageId') = (
            SELECT message_id FROM orchestration_v2_projection_messages
            WHERE json_extract(payload_json, '$.text') LIKE 'TWO%'
          )
        `,
      ),
      replayed((report) => {
        const found = exact(report).differences;
        assert.sameDeepMembers(
          found.map(({ event, expected, recorded, judge }) => [
            event,
            expected.split(", ").at(-1),
            recorded,
            judge.split(":")[0],
          ]),
          [
            ["Arrives Other", "join it", "wait it", "look"],
            ["Arrives Other", "join it", "wait it", "server's fault"],
            ["Arrives Card", "join it", "join it", "server's fault"],
          ],
        );
        assert.include(found[0]?.decidedBy, {
          "it is": "an agent",
          "the server says it waits for": "other",
        });
      }),
    ),
  );

  it.effect("reports a planted difference, and explains it without its contents", () =>
    story(
      "planted",
      aGoodDay,
      Story.perform(
        "the log says that the server held the Bot's second message",
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            UPDATE orchestration_events
            SET payload_json = json_set(payload_json, '$.queueHeld', json('true'))
            WHERE event_type = 'run.created' AND command_id = (
              SELECT command_id FROM orchestration_events
              WHERE event_type = 'message.updated' AND command_id IS NOT NULL
                AND json_extract(payload_json, '$.text') LIKE 'TWO%'
              ORDER BY sequence LIMIT 1
            )
          `,
        ),
      ),
      replayed((report, again) => {
        const planted = exact(report).differences.find(({ event }) => event === "Arrives Other");
        assert.include(planted, { expected: "wait it", recorded: "hold it, wait it", count: 1 });
        const reference = planted!.examples[0]!;
        const asked = again({ references: ["nothing-has-this", reference] });
        const everyKind = again({ ofEachKind: 1 });
        for (const explained of [asked, everyKind]) {
          assert.lengthOf(explained.explained!, 1);
          assert.include(explained.explained![0], {
            reference,
            expected: "wait it",
            recorded: "hold it, wait it",
          });
          assert.notInclude(said(explained), MARKER);
          assert.notMatch(said(explained), /bot-guide|bot-studio|\b(?:run|message|thread):\w/u);
        }
      }),
    ),
  );

  it.effect(
    "agrees with the older path about the owner's words after somebody else's failed turn",
    () =>
      storyOf(
        { name: "failed", nukoCoreDecidesBotTurns: false },
        botSends("ONE"),
        starts(/ONE/),
        later,
        ownerSends("And the poster?"),
        Story.call(Provider.steerTurn, { threadId: bot, text: /And the poster/ }),
        Story.succeed(Provider.steerTurn),
        later,
        Story.emit(Provider.turnFailed(bot, { message: MARKER, class: "transport_error" })),
        later,
        replayed((report) => {
          assert.deepEqual(exact(report).differences, []);
          assert.notInclude(said(report), MARKER);
        }),
      ),
  );

  whenBuilt("core_wakes")(
    "counts a worker's failure that was kept back, and news that went down with its turn",
    () =>
      story(
        "wakes",
        ownerSends("Check the deploy"),
        starts(/Check the deploy/),
        linkedTurnEnds(bot, `ONE ${MARKER}`, Thread.ref("worker"), { outcome: "failed" }),
        answers(bot, `Deployed ${MARKER}`),
        starts(/ONE/),
        Story.emit(Provider.turnFailed(bot, { message: MARKER, class: "provider_error" })),
        later,
        Story.perform(
          "the end of another failed run is on record as told",
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`
            INSERT INTO nuko_bot_wakes (wake_key, bot_thread_id, text, notification_json,
              queued_at, sent_at, worker_key, subject_key, is_terminal)
            SELECT '["here","worker","' || thread_id || '","run:' || run_id || '"]', thread_id,
              '', '{}', 1000, 1000, 'worker', 'worker', 1
            FROM orchestration_v2_projection_runs WHERE status = 'failed'
          `,
          ),
        ),
        replayed((report) => {
          const [found] = partsOf(report, "wakes");
          assert.sameDeepMembers(
            found!.differences.map(({ event, expected, recorded }) => [event, expected, recorded]),
            [
              ["A worker's end arrives", "told", "kept back"],
              ["A turn with news ends", "told again", "done"],
            ],
          );
          assert.isTrue(
            found!.differences.every(({ judge }) => judge.startsWith("server's fault: ")),
          );
          assert.notInclude(said(report), MARKER);
        }, "wakes"),
      ),
  );

  whenBuilt("core_answers")(
    "takes a reminder as told for the turn it follows, and an answer the Bot asked for as its own work",
    () =>
      story(
        "answers-right",
        createsBots(third),
        linkedTurnEnds(third, "THIRD_DONE"),
        Story.turnStarts(third, /THIRD_DONE/),
        messagesBot(third, bot, `Which day? ${MARKER}`, QUEUE, true),
        starts(/Which day/),
        messagesBot(bot, other, `Which day works? ${MARKER}`, QUEUE, true),
        answers(other, `OTHER is done ${MARKER}`),
        Story.turnStarts(other, /Which day works/),
        answers(other, `Monday ${MARKER}`),
        joins(/Monday/),
        answers(bot, `On Monday ${MARKER}`),
        later,
        joins(/On Monday/, third),
        messagesBot(third, bot, `And the hour? ${MARKER}`, QUEUE, true),
        starts(/And the hour/),
        later,
        restarts,
        starts(/Continue where you left off/),
        ownerSends("And the poster?"),
        joins(/And the poster/),
        answers(bot, `At nine ${MARKER}`),
        starts(/was not sent/),
        later,
        replayed((report) => {
          const [found] = partsOf(report, "answers");
          assert.deepEqual(
            found!.differences.filter(({ decidedBy }) => decidedBy.asker === "Bot"),
            [],
          );
          assert.deepEqual(found!.byEvent["A turn ends, Restarted"], { compared: 1, equal: 1 });
        }, "answers"),
      ),
  );

  whenBuilt("core_answers")(
    "counts a reminded turn as reminded, also when a closing text went to the asker later",
    () =>
      story(
        "reminded",
        createsBots(third),
        linkedTurnEnds(third, "THIRD_DONE"),
        Story.turnStarts(third, /THIRD_DONE/),
        messagesBot(third, bot, `Which day? ${MARKER}`, QUEUE, true),
        starts(/Which day/),
        ownerSends("And the poster?"),
        joins(/And the poster/),
        answers(bot, `Monday ${MARKER}`),
        starts(/was not sent/),
        later,
        inTheRows(
          "the closing text reached the asker as well",
          (sql) => sql`
            INSERT INTO orchestration_v2_projection_messages
            SELECT 'nuko-bot-reply:' || run_id || ':' || ${third}, ${third}, run_id, node_id, role,
              streaming, created_at, updated_at, payload_json, search_text, cjk_bigrams
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ${bot} AND json_extract(payload_json, '$.text') LIKE 'Which day%'
          `,
        ),
        replayed((report) => {
          const [found] = partsOf(report, "answers");
          assert.deepEqual(found!.differences, []);
          assert.isAtLeast(found!.equal, 2);
        }, "answers"),
        inTheRows(
          "only the turn itself still says that the owner took part",
          (sql) => sql`
            DELETE FROM orchestration_v2_projection_messages
            WHERE thread_id = ${bot} AND json_extract(payload_json, '$.text') LIKE 'And the poster%'
          `,
        ),
        replayed((report) => {
          const [found] = partsOf(report, "answers");
          assert.deepEqual(found!.differences, []);
          assert.isAtLeast(found!.equal, 1);
        }, "answers"),
      ),
  );

  whenBuilt("core_answers")("counts an asker that never hears of a turn that failed", () =>
    story(
      "answers",
      ownerStarts(bot, `Which day works for the opening? ${MARKER}`),
      messagesBot(bot, other, `Which day works? ${MARKER}`, QUEUE, true),
      answers(other, `OTHER is done ${MARKER}`),
      Story.turnStarts(other, /Which day works/),
      answers(bot, `I asked the studio ${MARKER}`),
      later,
      Story.emit(Provider.turnFailed(other, { message: MARKER, class: "provider_error" })),
      later,
      inTheRows(
        "an older server told the asker nothing",
        (sql) => sql`
          DELETE FROM orchestration_v2_projection_messages WHERE message_id LIKE 'nuko-bot-reply:%'
        `,
      ),
      replayed((report) => {
        const [found] = partsOf(report, "answers");
        const silent = found!.differences.find(({ event }) => event === "A turn ends, Failed");
        assert.include(silent, { expected: "no answer, Failed", recorded: "nothing", count: 1 });
        assert.include(silent?.decidedBy, { asker: "Bot", shared: false });
        assert.match(silent?.judge ?? "", /^server's fault: /u);
        assert.notInclude(said(report), MARKER);
      }, "answers"),
    ),
  );
});
