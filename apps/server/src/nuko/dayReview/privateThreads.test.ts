import { beforeEach, assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { nukoQuestionAnswerMessageId } from "../botChat/answerMessage.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { collectLocalThreads } from "./collector.ts";
import { countHidden, makePrivateThreads } from "./privateThreads.ts";
import { swapBotDecidesOffTheRecord } from "../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const at = (hour: number, minute = 0) =>
  `2026-12-09T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
const SINCE = "2026-12-09T08:00:00.000Z";
const UNTIL = "2026-12-10T08:00:00.000Z";
const SECRET = "Keep this private: the lighthouse opens for Mira on the ninth of May";
const TOLD = "Report: the lighthouse opens for Mira on the ninth of May, page is ready.";
const PLAIN = "Tidy the settings page.";
const INCOGNITO = "Go incognito: plan the surprise";

const thread = Effect.fn("thread")(function* (
  id: string,
  hour: number,
  payload: object,
  title = "Work",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, payload_json, provider_instance_id)
    VALUES (${id}, 'project:a', ${title}, 'opencode', 'full-access', 'default',
      ${at(hour, 30)}, ${at(hour, 45)}, ${JSON.stringify(payload)}, 'opencode')`;
});

const turn = Effect.fn("turn")(function* (
  threadId: string,
  hour: number,
  said: string,
  {
    answer = "Done.",
    message = {},
    run = {},
    status = "completed",
  }: {
    readonly answer?: string;
    readonly message?: { readonly id?: string; readonly [field: string]: unknown };
    readonly run?: object;
    readonly status?: string;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const runId = `run:${threadId}:${hour}`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES (${runId}, ${threadId}, ${hour}, 'opencode', ${status}, ${at(hour)},
      ${status === "completed" ? at(hour, 50) : null}, ${JSON.stringify(run)})`;
  for (const [role, text, extra] of [
    ["user", said, { createdBy: "user", creationSource: "web", ...message }],
    ["assistant", answer, { createdBy: "agent", creationSource: "provider" }],
  ] as const) {
    const payload = {
      id: `${role}:${threadId}:${hour}`,
      threadId,
      runId,
      nodeId: null,
      role,
      text,
      attachments: [],
      streaming: false,
      createdAt: at(hour, 1),
      updatedAt: at(hour, 1),
      ...extra,
    };
    yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${payload.id}, ${threadId}, ${runId}, NULL, ${role}, 0, ${at(hour, 1)}, ${at(hour, 1)},
        ${JSON.stringify(payload)})`;
  }
});

const byAgent = { createdBy: "agent", creationSource: "mcp" };
const bot = (id: string) => thread(id, 1, { createdBy: "user", botConfig: { enabled: true } });
const worker = (id: string, hour: number, said = PLAIN, answer = "Done.") =>
  thread(id, hour, { createdBy: "agent" }).pipe(
    Effect.andThen(turn(id, hour + 1, said, { answer, message: byAgent })),
  );

const hidden = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* collectLocalThreads(
    sql,
    { machine: "here", environmentId: "env:here", windowStart: SINCE, windowEnd: UNTIL },
    yield* makePrivateThreads(sql, SINCE),
  );
  return Object.fromEntries(threads.map(({ threadId, hiddenBy }) => [threadId, hiddenBy]));
});

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  test.pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("own_words: the owner's message, not an agent's private tone", () =>
  run(
    Effect.gen(function* () {
      yield* thread("own", 9, { createdBy: "user" });
      yield* turn("own", 12, SECRET);
      yield* worker("briefed", 9, "Keep this confidential and fix the form.", "I told nobody.");
      assert.deepEqual(yield* hidden, { own: "own_words", briefed: null });
    }),
  ),
);

it.effect("a long scheduled prompt that contains the word private hides nothing", () =>
  run(
    Effect.gen(function* () {
      const step = "Read the open tasks, then write a short report for the owner.";
      const prompt = `${`${step} `.repeat(200)}Keep this private: never paste a key. ${step}`;
      yield* thread("scheduled", 9, { createdBy: "user" });
      yield* turn("scheduled", 10, prompt, { message: { scheduledTaskId: "task:a" } });
      yield* worker("during", 10);
      yield* worker("shares-words", 12, step);
      assert.deepEqual(yield* hidden, { scheduled: null, during: null, "shares-words": null });
    }),
  ),
);

it.effect("forgotten: any Bot's forgotten claim, or a card whose answer is withheld", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* bot("bot:a");
      yield* bot("bot:b");
      yield* worker("states", 9, PLAIN, "Note: the menu page uses the old header font.");
      yield* worker(
        "quotes",
        9,
        PLAIN,
        "I checked the site for Mira, saw that “the menu page uses the old header font”, and left the footer, the colors and the photos alone.",
      );
      yield* worker("shares", 9, PLAIN, "The menu has a new font. The old page header is gone.");
      yield* thread("resent", 9, { createdBy: "user" });
      yield* turn("resent", 14, "Blue", { message: { id: nukoQuestionAnswerMessageId("q1", 2) } });
      yield* addMemoryControlRule(
        {
          botThreadId: ThreadId.make("bot:a"),
          mode: "forget",
          claim: "The menu page uses the old header font",
        },
        sql,
      );
      yield* addMemoryControlRule(
        {
          botThreadId: ThreadId.make("bot:b"),
          mode: "withhold",
          excludedMessageIds: [nukoQuestionAnswerMessageId("q1", 0)],
        },
        sql,
      );
      assert.deepEqual(yield* hidden, {
        states: "forgotten",
        quotes: "forgotten",
        shares: null,
        resent: "forgotten",
      });
    }),
  ),
);

it.effect("repeated: private words the owner wrote in a Bot chat or any other thread", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* turn("bot:a", 9, SECRET);
      yield* thread("own", 9, { createdBy: "user" });
      yield* turn("own", 9, "Off the record: Theo sells the blue boat before winter");
      yield* worker("from-bot", 12, PLAIN, TOLD);
      yield* worker("from-thread", 12, "Theo sells the blue boat before winter, so plan it.");
      yield* worker("clean", 12);
      assert.deepEqual(yield* hidden, {
        own: "own_words",
        "from-bot": "repeated",
        "from-thread": "repeated",
        clean: null,
      });
    }),
  ),
);

it.effect("private_time: created or sent an agent's message while a private turn ran", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* turn("bot:a", 10, INCOGNITO);
      yield* worker("created", 10);
      yield* worker("messaged", 9);
      yield* thread("typed", 9, { createdBy: "user" });
      yield* turn("typed", 10, PLAIN);
      yield* worker("after", 11);
      assert.deepEqual(yield* hidden, {
        created: "private_time",
        messaged: "private_time",
        typed: null,
        after: null,
      });
    }),
  ),
);

it.effect(
  "private_time lasts an hour longer for a linked machine, which restamps queued messages",
  () =>
    run(
      Effect.gen(function* () {
        yield* bot("bot:a");
        yield* turn("bot:a", 10, INCOGNITO);
        const here = yield* makePrivateThreads(yield* SqlClient.SqlClient, SINCE);
        const received = (threads: typeof here, hour: number, minute: number) =>
          threads.hiddenBy({
            createdAt: Date.parse(at(9)),
            said: [
              {
                id: "a",
                text: PLAIN,
                at: Date.parse(at(hour, minute)),
                byOwner: false,
                fromAgent: true,
              },
            ],
            texts: [],
          });
        const linked = here.onLinkedMachine([]);
        assert.strictEqual(received(linked, 11, 45), "private_time");
        assert.isNull(received(linked, 11, 55));
        assert.isNull(received(here, 11, 45));
      }),
    ),
);

it.effect("private_time lasts while the private run is still queued", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* turn("bot:a", 10, INCOGNITO, { status: "queued" });
      yield* worker("before", 8);
      yield* worker("during", 14);
      assert.deepEqual(yield* hidden, { before: null, during: "private_time" });
    }),
  ),
);

it.effect.each([
  "restartContinuationOfRunId",
  "usageLimitContinuationOfRunId",
  "manualContinuationOfRunId",
])("private_time follows a run continued through %s", (field) =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* turn("bot:a", 9, INCOGNITO);
      yield* turn("bot:a", 12, "Continue.", {
        message: byAgent,
        run: { [field]: "run:bot:a:9" },
      });
      yield* turn("bot:a", 15, PLAIN);
      yield* worker("continued", 12);
      yield* worker("later", 15);
      assert.deepEqual(yield* hidden, { continued: "private_time", later: null });
    }),
  ),
);

it.effect("a private request forwarded to another Bot hides by time, then only by its words", () =>
  run(
    Effect.gen(function* () {
      yield* bot("bot:a");
      yield* bot("bot:b");
      yield* turn("bot:a", 10, SECRET);
      yield* turn("bot:b", 10, SECRET, { message: { ...byAgent, senderThreadId: "bot:a" } });
      yield* worker("during", 10);
      yield* worker("later-repeats", 13, TOLD);
      yield* worker("later-clean", 13);
      assert.deepEqual(yield* hidden, {
        during: "private_time",
        "later-repeats": "repeated",
        "later-clean": null,
      });
    }),
  ),
);

it.effect("unread: a message that cannot be read, or a query that failed", () =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* worker("broken", 9);
      yield* worker("whole", 9);
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{}'
        WHERE thread_id = 'broken' AND role = 'user'`;
      assert.deepEqual(yield* hidden, { broken: "unread", whole: null });
      const readable = yield* makePrivateThreads(sql, SINCE);
      yield* sql`DROP TABLE orchestration_v2_projection_messages`;
      assert.deepEqual(yield* hidden, { broken: "unread", whole: "unread" });
      const threads = yield* collectLocalThreads(
        sql,
        { machine: "here", environmentId: null, windowStart: SINCE, windowEnd: UNTIL },
        readable,
      );
      assert.deepEqual(countHidden([...threads, {}]), { unread: 2 });
    }),
  ),
);

it.effect("takes six words in a row for a repeat, or a whole message of four or five", () =>
  run(
    Effect.gen(function* () {
      const none = yield* makePrivateThreads(yield* SqlClient.SqlClient, SINCE);
      const repeated = (secret: string, text: string) => {
        const said = { id: "a", text: secret, at: 0, byOwner: true, fromAgent: false };
        const known = none.onLinkedMachine([said]);
        return known.hiddenBy({ createdAt: 0, said: [], texts: [text] }) === "repeated";
      };
      const long = "Don't tell anyone that the lighthouse opens for Mira in May";
      assert.isTrue(repeated(long, "So: THE lighthouse opens, for Mira in May!"));
      assert.isFalse(repeated(long, "the lighthouse opens for Mira soon"));
      assert.isTrue(repeated("Off the record: Mira resigned", "off the record, Mira resigned."));
      assert.isFalse(repeated("keep this private", "keep this private, please"));
    }),
  ),
);
