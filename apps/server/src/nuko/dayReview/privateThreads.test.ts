import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { addMemoryControlRule, resetMemoryControlStoreForTest } from "../memory/controlRules.ts";
import { collectLocalThreads } from "./collector.ts";
import { countHidden, isRepeated, makePrivateThreads, repeatsOf } from "./privateThreads.ts";

const at = (hour: number, minute = 0) =>
  `2026-12-09T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
const SINCE = "2026-12-09T08:00:00.000Z";
const UNTIL = "2026-12-10T08:00:00.000Z";
const SECRET = "Keep this private: the lighthouse opens for Mira on the ninth of May";
const TOLD = "Report: the lighthouse opens for Mira on the ninth of May, page is ready.";
const PLAIN = "Tidy the settings page.";
const BOT = "bot:site";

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
  answer = "Done.",
  by: "user" | "agent" = "user",
) {
  const sql = yield* SqlClient.SqlClient;
  const run = `run:${threadId}:${hour}`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
    VALUES (${run}, ${threadId}, ${hour}, 'opencode', 'completed', ${at(hour)}, ${at(hour, 50)}, '{}')`;
  for (const [role, text] of [
    ["user", said],
    ["assistant", answer],
  ] as const) {
    const id = `${role}:${threadId}:${hour}`;
    const payload = {
      id,
      threadId,
      runId: run,
      nodeId: null,
      role,
      text,
      attachments: [],
      streaming: false,
      createdBy: role === "user" ? by : "agent",
      creationSource: role === "user" && by === "user" ? "web" : "mcp",
      createdAt: at(hour, 1),
      updatedAt: at(hour, 1),
    };
    yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id}, ${threadId}, ${run}, NULL, ${role}, 0, ${at(hour, 1)}, ${at(hour, 1)},
        ${JSON.stringify(payload)})`;
  }
});

const bot = thread(BOT, 1, {
  createdBy: "user",
  botConfig: { enabled: true },
  lineage: { parentThreadId: null },
});
const worker = (id: string, hour: number, parent: string, answer = "Done.") =>
  thread(id, hour, {
    createdBy: "agent",
    lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
  }).pipe(Effect.andThen(turn(id, hour + 1, PLAIN, answer, "agent")));

const hidden = Effect.gen(function* () {
  const threads = yield* collectLocalThreads(yield* SqlClient.SqlClient, {
    machine: "here",
    environmentId: "env:here",
    windowStart: SINCE,
    windowEnd: UNTIL,
  });
  return Object.fromEntries(threads.map(({ threadId, hiddenBy }) => [threadId, hiddenBy]));
});

const run = <A, E>(test: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  test.pipe(
    Effect.ensuring(Effect.sync(resetMemoryControlStoreForTest)),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("judges the owner's own words, not an agent's brief or report that sounds private", () =>
  run(
    Effect.gen(function* () {
      const brief = "Do not tell the client yet. Keep this confidential and fix the form.";
      yield* thread("own", 9, { createdBy: "user" });
      yield* turn("own", 10, SECRET);
      yield* thread("plain", 9, { createdBy: "user" });
      yield* turn("plain", 10, PLAIN, "I will not share this secret key.");
      yield* bot;
      yield* turn(BOT, 9, "Fix the form");
      yield* thread("briefed", 9, {
        createdBy: "agent",
        lineage: { parentThreadId: BOT, relationshipToParent: "subagent" },
      });
      yield* turn("briefed", 10, brief, "Done, I told nobody.", "agent");
      assert.deepEqual(yield* hidden, { own: "own_words", plain: null, briefed: null });
    }),
  ),
);

it.effect("hides an agent's report that repeats something private the owner said", () =>
  run(
    Effect.gen(function* () {
      yield* bot;
      yield* turn(BOT, 9, SECRET);
      yield* turn(BOT, 12, "Now fix the form");
      yield* worker("repeats", 12, BOT, TOLD);
      yield* worker("clean", 12, BOT);
      assert.deepEqual(yield* hidden, { repeats: "repeated", clean: null });
    }),
  ),
);

it.effect("hides everything launched from a private turn, at any depth", () =>
  run(
    Effect.gen(function* () {
      yield* bot;
      yield* turn(BOT, 9, "Go incognito: plan the surprise");
      yield* worker("child", 9, BOT);
      yield* worker("grandchild", 10, "child");
      yield* thread("launched", 11, {
        createdBy: "agent",
        launchedFrom: { threadId: "grandchild" },
        lineage: { parentThreadId: null },
      });
      yield* turn("launched", 12, PLAIN, "Done.", "agent");
      yield* turn(BOT, 14, PLAIN);
      yield* worker("later", 14, BOT);
      assert.deepEqual(yield* hidden, {
        child: "private_launch",
        grandchild: "private_launch",
        launched: "private_launch",
        later: null,
      });
    }),
  ),
);

it.effect(
  "hides what the launching Bot was asked to forget, and applies every Bot's rules to an unknown launcher",
  () =>
    run(
      Effect.gen(function* () {
        yield* bot;
        yield* turn(BOT, 9, PLAIN);
        yield* worker("known", 9, BOT, "The lighthouse party page is ready.");
        yield* thread("unknown", 9, { createdBy: "agent", lineage: { parentThreadId: null } });
        yield* turn("unknown", 10, "Build the lighthouse party page.", "Done.", "agent");
        yield* thread("own", 9, { createdBy: "user" });
        yield* turn("own", 10, "Build the lighthouse party page.");
        yield* addMemoryControlRule(
          { botThreadId: ThreadId.make(BOT), mode: "forget", claim: "lighthouse party" },
          yield* SqlClient.SqlClient,
        );
        assert.deepEqual(yield* hidden, { known: "forgotten", unknown: "forgotten", own: null });
      }),
    ),
);

it.effect("hides a thread it could not read whole, and counts without any text", () =>
  run(
    Effect.gen(function* () {
      const { hiddenBy } = yield* makePrivateThreads(yield* SqlClient.SqlClient, SINCE);
      const launched = { by: "nobody", createdAt: at(9) } as const;
      const unread = yield* hiddenBy({ launched, said: null, texts: [PLAIN] });
      assert.strictEqual(unread, "unread");
      assert.deepEqual(countHidden([{ hiddenBy: unread }, { hiddenBy: "unread" }, {}]), {
        unread: 2,
      });
    }),
  ),
);

it.effect("hides a thread that states a forgotten claim, not one that shares its topic", () =>
  run(
    Effect.gen(function* () {
      yield* bot;
      yield* turn(BOT, 9, PLAIN);
      yield* worker("states", 9, BOT, "Note: the menu page uses the old header font.");
      yield* worker(
        "shares",
        9,
        BOT,
        "The menu uses a new font. The old page and its header are gone.",
      );
      yield* addMemoryControlRule(
        {
          botThreadId: ThreadId.make(BOT),
          mode: "forget",
          claim: "The menu page uses the old header font",
          createdBy: "bot",
        },
        yield* SqlClient.SqlClient,
      );
      assert.deepEqual(yield* hidden, { states: "forgotten", shares: null });
    }),
  ),
);

it("takes six words in a row for a repeat, or a whole message of four or five", () => {
  const repeated = (secrets: ReadonlyArray<string>, texts: ReadonlyArray<string>) =>
    isRepeated([repeatsOf(secrets)], texts);
  const long = ["Don't tell anyone that the lighthouse opens for Mira in May"];
  assert.isTrue(repeated(long, ["So: THE lighthouse opens, for Mira in May!"]));
  assert.isFalse(repeated(long, ["the lighthouse opens for Mira soon"]));
  assert.isTrue(repeated(["off record: Mira resigned"], ["He wrote: off record, Mira resigned."]));
  assert.isFalse(repeated(["keep this private"], ["keep this private, please"]));
});
