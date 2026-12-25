import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, beforeEach, it } from "@effect/vitest";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskUpsertSchedule } from "@t3tools/contracts/scheduledTask";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { morningBriefRunText, morningBriefText } from "../morningBrief.ts";
import { swapNukoOwner } from "../owner.ts";
import { routineOf, services } from "../routines/RoutineService.testkit.ts";
import { botId, makeRoutineWorld } from "../routines/RoutineTestkit.ts";
import { TEST_OWNER } from "../testOwner.ts";
import { readChecksLine } from "./mailSight.ts";
import { makeMailSightLook } from "./MailSightDaemon.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 5, 13);
const daily: ScheduledTaskUpsertSchedule = { type: "fixed_time", timeOfDay: "09:00" };

interface FakeMailbox {
  id: string;
  address: string;
  status: string;
  lastSyncAt: number;
  connectedAt: number;
  lastError: string | null;
  syncs: boolean;
}

const mailbox = (id: string, address: string): FakeMailbox => ({
  id,
  address,
  status: "connected",
  lastSyncAt: START,
  connectedAt: START,
  lastError: null,
  syncs: true,
});

const outageWorld = () => {
  const world = makeRoutineWorld();
  world.bot.botConfig = { enabled: true, muteChildren: false, chief: true };
  const work = mailbox("mbx_work-1", "alex@work.example");
  const home = mailbox("mbx_home_2", "alex@home.example");
  const behest = {
    mailboxes: [work, home],
    answer: "list" as "list" | "error" | "hangs",
    settingOn: true,
    reads: 0,
  };
  const http = HttpClient.make((request) =>
    Effect.suspend(() => {
      behest.reads += 1;
      if (behest.answer === "hangs") return Effect.never;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          behest.answer === "error"
            ? new Response("down", { status: 502 })
            : Response.json({
                mailboxes: behest.mailboxes.map(({ syncs: _syncs, ...listed }) => listed),
              }),
        ),
      );
    }),
  );
  const settings = {
    getSettings: Effect.sync(() => ({
      nukoSight: behest.settingOn,
      mcpServers: {
        behest: {
          transport: {
            type: "http",
            url: "https://behest.test/mcp",
            headers: [{ name: "Authorization", value: "agent-token" }],
          },
        },
      },
    })),
  } as unknown as ServerSettingsService["Service"];
  const start = makeMailSightLook.pipe(
    Effect.map((look) => {
      const lookNow = look().pipe(Effect.provideService(HttpClient.HttpClient, http));
      return {
        look: lookNow,
        pass: (minutes: number) =>
          Effect.gen(function* () {
            for (let gone = 0; gone < minutes; gone += 5) {
              yield* SlowClock.adjust("5 minutes");
              const now = yield* Clock.currentTimeMillis;
              for (const one of behest.mailboxes) if (one.syncs) one.lastSyncAt = now - MINUTE;
              yield* lookNow;
            }
          }),
      };
    }),
    Effect.provideService(ServerSettingsService, settings),
  );
  const posts = () => [...world.posted.values()].map(({ text }) => text);
  const refuse = (one: FakeMailbox) => {
    one.syncs = false;
    one.status = "error";
    one.lastError = "the provider rejected the sign-in; reconnect this mailbox";
  };
  const heal = (one: FakeMailbox) => {
    one.syncs = true;
    one.status = "connected";
    one.lastError = null;
  };
  const save = Effect.fnUntraced(function* (title: string, prompt: string) {
    const { routines } = yield* services;
    return (yield* routines.save(
      { botThreadId: botId, title, prompt, schedule: daily },
      { kind: "user" },
    )).task.id;
  });
  const runRoutine = Effect.fnUntraced(function* (
    id: ScheduledTaskId,
    reply: string,
    call?: unknown,
    meanwhile: Effect.Effect<unknown> = Effect.void,
  ) {
    const { routines, scheduled } = yield* services;
    yield* SlowClock.adjust("1 second");
    yield* scheduled.runNow({ id });
    yield* meanwhile;
    const worker = world.launched.at(-1)!.threadId!;
    const run = world.finishRun(worker, "completed", reply);
    if (call !== undefined)
      world.turnItems.set(worker, [
        { type: "dynamic_tool", status: "completed", runId: run.id, input: call } as never,
      ]);
    yield* routines.handleRunSettled({ threadId: worker, runId: run.id, outcome: "completed" });
    return { result: (yield* routineOf(id)).lastResult!, worker };
  });
  return { world, work, home, behest, start, posts, refuse, heal, save, runRoutine };
};

const play = <A, E, R>({ world }: ReturnType<typeof outageWorld>, body: Effect.Effect<A, E, R>) =>
  TestClock.setTime(START).pipe(
    Effect.andThen(body),
    Effect.provide(world.layer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
  );

it.effect("tells Alex once when a sign-in is refused and once when it is back", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      yield* server.pass(30);
      assert.deepStrictEqual(test.posts(), []);

      test.refuse(test.work);
      yield* server.pass(10);
      assert.strictEqual(test.posts().length, 1);
      assert.include(
        test.posts()[0]!,
        "I can't see new mail in alex@work.example since Dec 5, 8:29 AM ET. The mail provider refused the sign-in.",
      );
      assert.strictEqual([...test.world.posted.values()][0]!.threadId, botId);

      yield* server.pass(6 * 60);
      const restarted = yield* test.start;
      yield* restarted.pass(6 * 60);
      assert.strictEqual(test.posts().length, 1);

      test.heal(test.work);
      yield* restarted.pass(60);
      assert.strictEqual(test.posts().length, 2);
      assert.include(test.posts()[1]!, "I can see new mail in alex@work.example again.");

      test.refuse(test.work);
      yield* restarted.pass(10);
      test.work.status = "connected";
      yield* restarted.pass(5);
      test.refuse(test.work);
      yield* restarted.pass(10);
      assert.strictEqual(test.posts().length, 5, "a second outage without a sync between is told");
    }),
  );
});

it.effect("tells Alex about a mailbox that stays connected but stops syncing for an hour", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      yield* server.look;
      test.work.syncs = false;
      yield* server.pass(60);
      assert.deepStrictEqual(test.posts(), []);
      yield* server.pass(15);
      assert.strictEqual(test.posts().length, 1);
      assert.include(test.posts()[0]!, "alex@work.example since Dec 5, 8:00 AM ET");
    }),
  );
});

it.effect("files a late mailbox as unseen before it is news", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      const check = yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      yield* server.look;
      test.work.syncs = false;
      yield* server.pass(25);
      test.home.syncs = false;
      yield* server.pass(45);
      assert.deepStrictEqual(test.posts(), [], "Behest may only be slow with every mailbox");
      assert.strictEqual((yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind, "blind");
      test.home.syncs = true;
      yield* server.pass(5);
      assert.strictEqual(test.posts().length, 1);
      assert.include(test.posts()[0]!, "alex@work.example since Dec 5, 8:00 AM ET");
    }),
  );
});

it.effect("counts a mailbox as seen after an outage only once it has synced", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      test.behest.mailboxes = [test.work];
      const server = yield* test.start;
      const check = yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      yield* server.pass(10);
      test.work.syncs = false;
      test.behest.answer = "error";
      yield* server.pass(3 * 60);
      test.behest.answer = "list";
      yield* server.pass(10);
      assert.strictEqual(test.posts().length, 1);
      assert.strictEqual((yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind, "blind");
      test.work.syncs = true;
      yield* server.pass(5);
      assert.strictEqual(test.posts().length, 2);
      assert.include(test.posts()[1]!, "I can check the mailboxes again.");
      assert.strictEqual(
        (yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind,
        "nothing",
      );
    }),
  );
});

it.effect("keeps quiet about an error that Behest's next sync clears", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      yield* server.look;
      test.refuse(test.work);
      yield* server.pass(5);
      test.heal(test.work);
      yield* server.pass(60);
      assert.deepStrictEqual(test.posts(), []);
    }),
  );
});

it.effect.each([
  ["does not answer", "error"],
  ["answers but syncs nothing", "list"],
] as const)("calls it one outage when Behest itself %s", ([, down]) => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      yield* server.pass(10);
      test.behest.answer = down;
      test.work.syncs = false;
      test.home.syncs = false;
      yield* server.pass(3 * 60);
      assert.strictEqual(test.posts().length, 1);
      assert.include(test.posts()[0]!, "I can't check any mailbox since");
      assert.notInclude(test.posts()[0]!, "alex@");

      test.behest.answer = "list";
      test.home.syncs = true;
      yield* server.pass(30);
      test.work.syncs = true;
      yield* server.pass(60);
      assert.strictEqual(test.posts().length, 2);
      assert.include(test.posts()[1]!, "I can check the mailboxes again.");
    }),
  );
});

it.effect("never calls a mailbox blind because a status read failed or was slow", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      const check = yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      yield* server.pass(10);
      test.behest.answer = "error";
      yield* server.pass(30);
      test.behest.answer = "hangs";
      const slow = yield* server.look.pipe(Effect.forkChild({ startImmediately: true }));
      yield* SlowClock.adjust("1 minute");
      yield* Effect.yieldNow;
      assert.isDefined(slow.pollUnsafe(), "a slow read gives up");
      assert.strictEqual(
        (yield* test.runRoutine(check, "No mail.\nNOTHING TO REPORT")).result.kind,
        "nothing",
      );
      test.behest.answer = "list";
      yield* server.pass(60);
      assert.deepStrictEqual(test.posts(), []);
    }),
  );
});

it.effect("records a mailbox that was already blind at the first start without a message", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      test.refuse(test.work);
      const server = yield* test.start;
      const check = yield* test.save("Work mail", "Check alex@work.example for new mail.");
      yield* server.pass(3 * 60);
      assert.deepStrictEqual(test.posts(), []);
      assert.strictEqual((yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind, "blind");
      test.heal(test.work);
      yield* server.pass(30);
      assert.deepStrictEqual(test.posts(), []);
      test.refuse(test.work);
      yield* server.pass(30);
      assert.strictEqual(test.posts().length, 1);
    }),
  );
});

it.effect("files a quiet run as blind only when a mailbox it checks could not be seen", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const server = yield* test.start;
      const byPrompt = yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      const byCall = yield* test.save("Team mail", "Check the team inbox.");
      const other = yield* test.save(
        "Home mail",
        "Check alex@home.example. Skip malex@work.example.",
      );
      const reads = { args: ["threads", "list", "--mailbox", "mbx_work-1"] };
      yield* server.pass(10);

      assert.strictEqual(
        (yield* test.runRoutine(byPrompt, "No mail.\nNOTHING TO REPORT")).result.kind,
        "nothing",
      );
      const [kept] = yield* sql<{ mail_seen: string }>`
        SELECT mail_seen FROM nuko_routine_runs WHERE task_id = ${byPrompt}
      `;
      assert.deepStrictEqual(JSON.parse(kept!.mail_seen), {
        prompt: "Check mbx_work-1 for new mail.",
        mailboxes: [{ mailbox: "mbx_work-1", lastSyncAt: "2026-12-05T13:09:00.000Z" }],
      });

      test.refuse(test.work);
      yield* server.pass(10);
      const blind = yield* test.runRoutine(byPrompt, "No mail.\nNOTHING TO REPORT");
      assert.strictEqual(blind.result.kind, "blind");
      assert.strictEqual(
        blind.result.text,
        "Couldn't see alex@work.example since Dec 5, 8:09 AM ET.\n\nNo mail.",
      );
      assert.deepStrictEqual(test.world.sent, []);
      assert.include(test.world.settledThreads, blind.worker);

      assert.strictEqual(
        (yield* test.runRoutine(byCall, "NOTHING TO REPORT", reads)).result.kind,
        "blind",
      );
      assert.strictEqual(
        (yield* test.runRoutine(other, "NOTHING TO REPORT")).result.kind,
        "nothing",
      );
      const editedMeanwhile = yield* test.runRoutine(
        other,
        "NOTHING TO REPORT",
        undefined,
        sql`UPDATE scheduled_tasks SET prompt = 'Check mbx_work-1.' WHERE task_id = ${other}`.pipe(
          Effect.orDie,
        ),
      );
      assert.strictEqual(editedMeanwhile.result.kind, "nothing");
      const loud = yield* test.runRoutine(byPrompt, "The school wrote about the account.");
      assert.deepStrictEqual(
        [loud.result.kind, loud.result.text],
        ["attention", "The school wrote about the account."],
      );
      assert.strictEqual(test.world.sent.length, 1);
      yield* test.runRoutine(byPrompt, "NOTHING TO REPORT");
      yield* test.runRoutine(byPrompt, "The school wrote about the account.");
      assert.strictEqual(
        test.world.sent.length,
        2,
        "the same news after a quiet run is told again",
      );
    }),
  );
});

it.effect("ends the brief with what its checks can see, on quiet days too", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const line = Clock.currentTimeMillis.pipe(Effect.flatMap((now) => readChecksLine(sql, now)));
      const server = yield* test.start;
      yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      yield* test.save("Home mail", "Check mbx_home_2 for new mail.");
      yield* test.save("Site errors", "Check the site for new errors.");
      const { routines } = yield* services;
      yield* routines.save(
        {
          botThreadId: botId,
          title: "On a push",
          prompt: "Read it.",
          schedule: { type: "webhook" },
        },
        { kind: "user" },
      );
      yield* server.pass(10);
      assert.strictEqual(yield* line, "Checks: 2 can see, 1 can't be proven (Site errors).");
      test.refuse(test.work);
      yield* server.pass(10);
      const checks = yield* line;
      assert.strictEqual(
        checks,
        "Checks: 1 can see, 1 is blind (Work mail: alex@work.example since Dec 5, 8:09 AM ET), 1 can't be proven (Site errors).",
      );

      const team = yield* test.save("Team mail", "Check mbx_home_2 and the team inbox.");
      yield* test.runRoutine(team, "Home has news.", { mailbox: "mbx_work-1" });
      assert.include(yield* line, "2 are blind (Team mail: ");
      yield* sql`UPDATE scheduled_tasks SET prompt = 'Check mbx_home_2.' WHERE task_id = ${team}`;
      assert.include(yield* line, "Checks: 2 can see, 1 is blind (Work mail: ");
      yield* sql`UPDATE scheduled_tasks SET enabled = 0 WHERE task_id = ${team}`;

      const prompt = morningBriefRunText({
        now: "2026-12-05T13:20:00.000Z",
        since: null,
        bots: [],
        routines: [],
        lastNight: null,
        checks,
      });
      assert.isTrue(
        morningBriefText({ kind: "nothing", text: "" }, prompt).endsWith(`\n${checks}`),
      );
      assert.strictEqual(
        morningBriefText(
          { kind: "attention", text: "Done:\n- x\n**Checks:** 9 can see.\nChecks: red on one PR" },
          prompt,
        ),
        `Done:\n- x\nChecks: red on one PR\n${checks}`,
      );
      test.behest.mailboxes = [test.home];
      yield* server.pass(65);
      assert.strictEqual(yield* line, "Checks: 1 can see, 1 can't be proven (Site errors).");
    }),
  );
});

it.effect("leaves a mailbox out once the owner removes it from Behest", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const server = yield* test.start;
      const check = yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      yield* server.pass(10);
      test.refuse(test.work);
      yield* server.pass(10);
      assert.strictEqual(test.posts().length, 1);
      test.behest.mailboxes = [test.home];
      yield* server.pass(5);
      assert.strictEqual(
        (yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind,
        "nothing",
      );
      yield* server.pass(3 * 60);
      test.heal(test.work);
      test.behest.mailboxes = [test.work, test.home];
      yield* server.pass(3 * 60);
      assert.strictEqual(test.posts().length, 1);
      test.refuse(test.work);
      yield* server.pass(5);
      test.behest.mailboxes = [];
      yield* server.pass(5);
      assert.strictEqual(
        (yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind,
        "nothing",
      );
      assert.strictEqual(test.posts().length, 1);
    }),
  );
});

it.effect("does nothing with the setting off", () => {
  const test = outageWorld();
  return play(
    test,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const server = yield* test.start;
      const check = yield* test.save("Work mail", "Check mbx_work-1 for new mail.");
      yield* server.pass(10);
      test.refuse(test.work);
      yield* server.pass(10);
      assert.strictEqual(test.posts().length, 1);

      test.behest.settingOn = false;
      yield* server.pass(5);
      const reads = test.behest.reads;
      yield* server.pass(60);
      test.heal(test.work);
      yield* server.pass(60);
      assert.strictEqual(test.behest.reads, reads);
      assert.strictEqual(test.posts().length, 1);
      test.refuse(test.work);
      assert.strictEqual(
        (yield* test.runRoutine(check, "NOTHING TO REPORT")).result.kind,
        "nothing",
      );
      assert.isNull(yield* readChecksLine(sql, START + 3 * 60 * MINUTE));
    }),
  );
});
