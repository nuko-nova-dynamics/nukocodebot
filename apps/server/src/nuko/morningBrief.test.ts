import { assert, beforeEach, it } from "@effect/vitest";
import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../serverActivation.ts";
import {
  BRIEF_MAIL_NEEDS_CLAUDE,
  ensureMorningBriefTable,
  type MorningBriefFacts,
  morningBriefRunText,
  morningBriefText,
  nukoBriefReadsMail,
  threadWorkLinks,
  withNewBuild,
} from "./morningBrief.ts";
import { ensureOpenWorkTable } from "./openWork/openWorkStore.ts";
import { isToolFreeThread } from "./promises/toolFree.ts";
import { NukoGh, NukoGhError } from "./pullRequests/github.ts";
import * as RoutineService from "./routines/RoutineService.ts";
import { nukoBriefMail, nukoVoiceReplies } from "./routines/routineTasks.ts";
import { botId, makeRoutineWorld } from "./routines/RoutineTestkit.ts";
import { VOICE_REPLIES_MANAGED_HOOKS } from "./voice/check.ts";
import { JULIO_OWNER, swapNukoOwner } from "./owner.ts";

beforeEach(() => swapNukoOwner(JULIO_OWNER));

const noPullRequests = '{"data":{"search":{"issueCount":0,"nodes":[]}}}';

const run = <A, E>(
  world: ReturnType<typeof makeRoutineWorld>,
  body: Effect.Effect<
    A,
    E,
    RoutineService.RoutineService | ScheduledTaskService.ScheduledTaskService | SqlClient.SqlClient
  >,
  gh: (args: ReadonlyArray<string>) => Effect.Effect<string, NukoGhError> = () =>
    Effect.succeed(noPullRequests),
) =>
  body.pipe(
    Effect.provide(world.layer),
    Effect.provideService(ServerActivation, Effect.never),
    Effect.provide(SqlitePersistence.layerMemory),
    Effect.provideService(NukoGh, { run: gh }),
  );

const services = Effect.all({
  routines: RoutineService.RoutineService,
  scheduled: ScheduledTaskService.ScheduledTaskService,
});

const chief = { enabled: true, muteChildren: false, chief: true } as const;

const briefRoutine = RoutineService.RoutineService.pipe(
  Effect.flatMap((routines) => routines.list()),
  Effect.map(({ routines }) => routines.find((routine) => routine.task.title === "Morning brief")),
);

const runBrief = (
  world: ReturnType<typeof makeRoutineWorld>,
  reply: string,
  outcome: "completed" | "failed" = "completed",
) =>
  Effect.gen(function* () {
    const { routines, scheduled } = yield* services;
    yield* scheduled.runNow({ id: (yield* briefRoutine)!.task.id });
    const launch = world.launched.at(-1)!;
    const threadId = launch.threadId!;
    world.finishRun(threadId, outcome, reply);
    yield* routines.handleRunSettled({
      threadId,
      runId: world.runs.get(threadId)![0]!.id,
      outcome,
    });
    return launch.initialMessage!.text;
  });

it.effect("gives the chief one morning brief at 8:00, and never remakes one Julio deleted", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      yield* routines.reconcile();
      assert.isUndefined(yield* briefRoutine);

      world.bot.botConfig = chief;
      yield* routines.reconcile();
      yield* routines.reconcile();
      const listed = (yield* routines.list()).routines.filter(
        (routine) => routine.kind !== "heartbeat" && routine.task.title !== "Voice check",
      );
      assert.lengthOf(listed, 1);
      const brief = listed[0]!;
      assert.strictEqual(brief.botThreadId, botId);
      assert.isTrue(brief.task.enabled);
      assert.strictEqual(
        brief.task.schedule.type === "fixed_time" ? brief.task.schedule.timeOfDay : null,
        "08:00",
      );

      yield* scheduled.delete({ id: brief.task.id });
      yield* routines.reconcile();
      assert.isUndefined(yield* briefRoutine);
    }),
  );
});

it.effect(
  "gives the run open work, waits, routine results, tracks previous brief, and wakes chief",
  () => {
    const world = makeRoutineWorld();
    const at = "2026-11-30T20:00:00.000Z";
    return run(
      world,
      Effect.gen(function* () {
        const { routines, scheduled } = yield* services;
        const sql = yield* SqlClient.SqlClient;
        yield* ensureOpenWorkTable(sql);
        yield* sql`
        INSERT INTO nuko_open_work
          (id, bot_thread_id, thread_id, title, state, outcome, started_at, changed_at, last_activity_at)
        VALUES
          (${"w0"}, ${botId}, ${"thread:w0"}, ${"Rotate logs"}, ${"reported"}, ${"completed"}, ${at}, ${"1969-12-31T06:00:00.000Z"}, ${at})
      `;
        world.bot.botConfig = {
          ...chief,
          openWork: [
            {
              id: "w1",
              title: "Fix login",
              threadId: ThreadId.make("thread:w1"),
              state: "running",
              startedAt: at,
              changedAt: at,
            },
            {
              id: "w2",
              title: "Ship docs",
              threadId: ThreadId.make("thread:w2"),
              state: "ended",
              outcome: "failed",
              unreported: true,
              startedAt: at,
              changedAt: at,
            },
            {
              id: "w3",
              title: "Pick a domain",
              threadId: ThreadId.make("thread:w3"),
              state: "needsInput",
              startedAt: at,
              changedAt: at,
            },
          ],
          approvalQuestions: [
            {
              threadId: ThreadId.make("thread:w1"),
              requestId: RuntimeRequestId.make("request:1"),
              question: "Let the worker push to main?",
              askedAt: at,
            },
          ],
        };
        yield* routines.reconcile();
        const prs = yield* routines.save(
          { botThreadId: botId, title: "PR queue", prompt: "Check the open PRs." },
          { kind: "user" },
        );
        yield* scheduled.runNow({ id: prs.task.id });
        const prRun = world.launched.at(-1)!.threadId!;
        world.finishRun(prRun, "completed", "Two PRs wait for review.");
        yield* routines.handleRunSettled({
          threadId: prRun,
          runId: world.runs.get(prRun)![0]!.id,
          outcome: "completed",
        });

        const text = yield* runBrief(world, "Needs you: Ship docs failed.");
        assert.include(text, "Previous brief: none, this is the first.");
        const waits = text.indexOf("Waits on Julio:");
        const work = text.indexOf("Open work:");
        const shipDocs = text.indexOf('- Scout: "Ship docs", ended (failed)');
        assert.isTrue(waits < shipDocs && shipDocs < work);
        assert.include(text, '"Let the worker push to main?"');
        assert.include(text, '"Two PRs wait for review."');
        assert.notInclude(text, '"Morning brief", ');
        assert.include(text, '- Scout: "Rotate logs", ended (completed) and reported to Julio at');
        const wake = world.sent.at(-1)!;
        assert.include(
          wake.text,
          "Send it to Julio with send_to_user, as written, in one message.",
        );
        assert.include(wake.text, "Needs you: Ship docs failed.");

        // Failed or undelivered briefs do not advance the Previous brief watermark; quiet day sends 1 line.
        const sent = /Now: (\S+)\./.exec(text)![1]!;
        yield* TestClock.adjust("1 day");
        yield* runBrief(world, "", "failed");
        yield* TestClock.adjust("1 day");
        world.setDeliverWakes(false);
        yield* runBrief(world, "Needs you: nothing new.");
        world.setDeliverWakes(true);
        yield* TestClock.adjust("1 day");
        assert.include(
          yield* runBrief(world, "All quiet.\nNOTHING TO REPORT"),
          `Previous brief: ${sent}.`,
        );
        assert.isTrue(
          world.sent
            .at(-1)!
            .text.endsWith("\n\nNothing new since the last brief, and nothing waits on you."),
        );
      }),
    );
  },
);

const mergedPr = "https://github.com/acme/app/pull/7";
const openPr = "https://github.com/acme/app/pull/9";

const withLinkedPullRequest = (world: ReturnType<typeof makeRoutineWorld>) => {
  const at = "2026-12-02T20:00:00.000Z";
  const workerId = ThreadId.make("thread:w1");
  world.addThread(workerId, {
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 7,
        url: mergedPr,
        source: "created",
        linkedAt: at,
        snapshot: {
          state: "open",
          title: "Fix login",
          headBranch: "fix-login",
          baseBranch: "main",
          isDraft: false,
          updatedAt: at,
          syncedAt: at,
        },
        stack: null,
      },
    ],
  });
  world.bot.botConfig = {
    ...chief,
    openWork: [
      {
        id: "w1",
        title: "Fix login",
        threadId: workerId,
        state: "running",
        startedAt: at,
        changedAt: at,
      },
    ],
  };
};

it.effect("shows merged PR status beside open PRs, and reports a Gap line when gh fails", () => {
  const world = makeRoutineWorld();
  let ghFails = false;
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      withLinkedPullRequest(world);
      yield* routines.reconcile();
      const text = yield* runBrief(world, "Done: Fix login merged.");
      assert.include(text, `its pull request ${mergedPr} is merged at 2026-12-03T07:45:00Z`);
      assert.include(text, `- ${openPr}, ready (checks passed)`);
      assert.notInclude(text, "Add search");

      ghFails = true;
      yield* TestClock.adjust("1 day");
      const failedPrompt = yield* runBrief(world, "");
      assert.include(
        failedPrompt,
        "Open PRs right now: could not be read (gh failed: not logged in).",
      );
      assert.include(
        morningBriefText({ kind: "nothing", text: "" }, failedPrompt),
        "Gap: open pull requests could not be read (gh failed: not logged in)",
      );
    }),
    (args) =>
      ghFails
        ? Effect.fail(new NukoGhError({ message: "gh failed: not logged in" }))
        : Effect.succeed(
            args[0] === "pr"
              ? '{"state":"MERGED","mergedAt":"2026-12-03T07:45:00Z","closedAt":"2026-12-03T07:45:00Z"}'
              : JSON.stringify({
                  data: {
                    search: {
                      issueCount: 1,
                      nodes: [
                        {
                          url: openPr,
                          title: "Add search",
                          isDraft: false,
                          mergeable: "MERGEABLE",
                          reviewDecision: "",
                          updatedAt: "2026-12-03T07:00:00Z",
                          repository: { nameWithOwner: "acme/app" },
                          commits: {
                            nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
                          },
                        },
                      ],
                    },
                  },
                }),
          ),
  );
});

it("checks the pull requests a thread shows, never one it unlinked", () => {
  const ref = (number: number) => ({
    projectId: ProjectId.make("project:acme"),
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
  });
  const link = (number: number, source: "created" | "stack-dismissed") => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}${source === "stack-dismissed" ? "/files" : ""}`,
    source,
    linkedAt: "2026-12-02T20:00:00.000Z",
    snapshot: null,
    stack: null,
  });
  const urls = (thread: Parameters<typeof threadWorkLinks>[0]) =>
    threadWorkLinks(thread).map((pr) => pr.url);
  assert.deepStrictEqual(
    urls({ pullRequests: [link(7, "stack-dismissed")], branchPullRequest: ref(7) }),
    [],
  );
  assert.deepStrictEqual(urls({ pullRequests: [], branchPullRequest: ref(8) }), [ref(8).url]);
  assert.deepStrictEqual(urls({ pullRequests: [link(9, "created")], branchPullRequest: ref(8) }), [
    link(9, "created").url,
  ]);
  assert.deepStrictEqual(urls({ linkedPullRequest: ref(5) }), [ref(5).url]);
});

it.effect("keeps the brief's and the voice check's runs without tools for good", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines, scheduled } = yield* services;
      const sql = yield* SqlClient.SqlClient;
      world.bot.botConfig = chief;
      yield* routines.reconcile();
      const listed = (yield* routines.list()).routines;
      const marked: Array<Array<string>> = [];
      for (const title of ["Morning brief", "Voice check"]) {
        const routine = listed.find((candidate) => candidate.task.title === title)!;
        yield* scheduled.runNow({ id: routine.task.id });
        const threadId = world.launched.at(-1)!.threadId!;
        assert.isTrue(yield* isToolFreeThread(sql, threadId), title);
        marked.push([threadId, routine.task.id]);
      }
      const rows = yield* sql<{ thread_id: string; task_id: string }>`
        SELECT thread_id, task_id FROM nuko_tool_free_threads ORDER BY marked_at, thread_id
      `;
      assert.sameDeepMembers(
        rows.map((row) => [row.thread_id, row.task_id]),
        marked,
      );
    }),
  );
});

it.effect("calls an update news only when it installed a build the last brief had not seen", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureMorningBriefTable(sql);
    yield* sql`INSERT INTO nuko_morning_brief (id, task_id, created_at) VALUES (1, 't', 'now')`;
    const update = (status: "ok" | "failed", commit: string) => ({
      catchUp: null,
      update: {
        id: "00000000-0000-0000-0000-000000000000",
        night: "2026-11-30",
        at: "2026-12-01T10:00:00.000Z",
        status,
        step: null,
        reason: null,
        logPath: "/tmp/log",
        commit,
        upstream: { main: null },
      },
    });
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const newBuild = (night: ReturnType<typeof update>) =>
      withNewBuild(sql, night).pipe(Effect.map((result) => result?.newBuild));
    assert.isFalse(yield* newBuild(update("ok", a)));
    assert.isFalse(yield* newBuild(update("ok", a)));
    assert.isFalse(yield* newBuild(update("failed", b)));
    assert.isTrue(yield* newBuild(update("ok", b)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("formats brief sections: routine age, last night, guest waits, promises, and sent mail/calendar", () => {
  const facts: MorningBriefFacts = {
    now: "2026-12-03T08:00:00.000Z",
    since: "2026-12-02T08:00:00.000Z",
    bots: [
      {
        name: "Scout",
        waiting: null,
        guestMessages: 2,
        approvalQuestions: [],
        openWork: [],
        reported: [],
      },
    ],
    routines: [
      {
        bot: "Nico",
        title: "Heartbeat",
        paused: false,
        note: null,
        lastResult: { kind: "attention", text: "Old status.", at: "2026-12-02T07:00:00.000Z" },
        waitsSince: null,
        heartbeat: true,
      },
      {
        bot: "Nico",
        title: "PR queue",
        paused: false,
        note: null,
        lastResult: { kind: "attention", text: "PR #240 pending.", at: "2026-12-03T05:00:00.000Z" },
        waitsSince: null,
        heartbeat: false,
      },
    ],
    promises: {
      open: [
        {
          id: "p1",
          bot: "Nico",
          link: "[Nico](t3://thread/env-1/bot-nico)",
          text: "Send Ana the pricing deck",
          who: "Ana",
          due: "2026-12-04",
          madeAt: "2026-12-01T15:00:00.000Z",
        },
      ],
      done: [{ text: "Reply to Marco", note: "Julio said it is done." }],
    },
    behestWeb: "https://atmybehest.com",
    sentMail: {
      threads: [
        {
          id: "thr_ana",
          subject: "Pricing",
          messages: [
            {
              from: "julio@example.com",
              to: "Ana Ruiz <ana@ruiz.test>",
              sentByJulio: true,
              at: "2026-11-30T10:00:00.000Z",
              text: "I'll send the deck by Friday.",
            },
          ],
        },
      ],
      events: [{ start: "2026-12-01T15:00:00Z", title: "Call with Dana" }],
      gap: null,
    },
    lastNight: {
      catchUp: {
        id: "00000000-0000-0000-0000-000000000000",
        night: "2026-11-30",
        at: "2026-12-01T09:12:00.000Z",
        status: "failed",
        step: "verify",
        reason: "Bot tests failed.",
        logPath: "/tmp/log",
        commit: null,
        upstream: { main: null },
      },
      update: null,
      newBuild: false,
    },
  };
  const text = morningBriefRunText(facts);
  assert.include(text, "text left out: the previous brief already had it");
  assert.include(text, '(3 h old): attention, "PR #240 pending."');
  assert.include(text, "2 guest message(s) wait to be sent or dismissed.");
  assert.include(text, 'Catch-up for the night of 2026-11-30: failed at "verify"');
  assert.include(text, 'Promise p1 to Ana: "Send Ana the pricing deck"');
  assert.include(text, '- "Pricing" ([mail](https://atmybehest.com/threads/thr_ana)):');
  assert.include(text, "- 2026-12-01T15:00:00Z: Call with Dana");
  assert.include(text, "Julio's promises from his chats with Bots:");

  // Another owner's brief names them, with their pronouns; only the settled note (data) says Julio.
  const restore = swapNukoOwner({ name: "Alex", pronouns: "they" });
  try {
    const alex = morningBriefRunText(facts);
    assert.notInclude(alex.replaceAll("Julio said it is done.", ""), "Julio");
    assert.include(
      alex,
      "Write Alex's morning brief from the facts below. The chief sends your final reply to them as written.",
    );
    assert.include(alex, "holds what Alex told someone they would do and has not done");
    assert.include(alex, "A promise is done when a later message of theirs delivers it");
    assert.include(alex, "Alex's promises from their chats with Bots:");
    assert.include(alex, "    Alex to Ana Ruiz <ana@ruiz.test> at");
  } finally {
    restore();
  }
});

it("gates mail reads on Claude and preserves server Gap lines across quiet, failed, and clipped briefs", () => {
  const providers = [
    { instanceId: "claude-a", driver: "claudeAgent" },
    { instanceId: "codex", driver: "codex" },
  ];
  assert.isTrue(nukoBriefReadsMail(providers, { instanceId: "claude-a" }));
  assert.isFalse(nukoBriefReadsMail(providers, { instanceId: "codex" }));
  assert.isFalse(nukoBriefReadsMail(providers, { instanceId: "gone" }));

  const prompt = morningBriefRunText({
    now: "2026-12-02T13:00:00.000Z",
    since: null,
    bots: [],
    routines: [],
    lastNight: null,
    promises: { open: [], done: [], notListed: 3 },
    sentMail: BRIEF_MAIL_NEEDS_CLAUDE,
  });
  const quiet = morningBriefText({ kind: "nothing", text: "" }, prompt);
  assert.include(quiet, "Gap: sent mail could not be read");
  assert.include(quiet, "Gap: 3 more open promise(s)");

  const full = morningBriefText({ kind: "attention", text: "x".repeat(4_100) }, prompt);
  assert.isAtMost(full.length, 4_000);
  assert.include(full, "Gap: sent mail could not be read");

  const failed = morningBriefText({ kind: "failed", text: "The run's turn failed." }, prompt);
  assert.include(failed, "The run's turn failed.");
  assert.include(failed, "Gap: sent mail could not be read");
});

it.effect(
  "surfaces unreadable Settings in brief mail and skips voice draft reads under managed hooks",
  () =>
    Effect.gen(function* () {
      const settings = {
        getSettings: Effect.fail({
          _tag: "ServerSettingsError",
          message: "secret file unreadable",
        }),
      } as unknown as Parameters<typeof nukoBriefMail>[0] extends Option.Option<infer S>
        ? S
        : never;
      const mail = yield* nukoBriefMail(Option.some(settings), true, Effect.succeed(false));
      assert.strictEqual(
        mail.sentMail?.gap,
        "Settings could not be read, so neither mail nor calendars were read",
      );

      let reads = 0;
      const read = Effect.sync(() => {
        reads++;
        return { pairs: [], skipped: { unsent: 0, unchanged: 0, ambiguous: 0 }, gap: null };
      });
      const drafts = [{ thread: "thr_ana" }];
      assert.deepStrictEqual(
        yield* nukoVoiceReplies(drafts, true, Effect.succeed(true), read),
        VOICE_REPLIES_MANAGED_HOOKS,
      );
      assert.strictEqual(reads, 0);
      yield* nukoVoiceReplies(drafts, true, Effect.succeed(false), read);
      assert.strictEqual(reads, 1);
    }),
);

it.effect("brief mail stays quiet without Behest and reports a Behest server it cannot use", () =>
  Effect.gen(function* () {
    type Settings = Parameters<typeof nukoBriefMail>[0] extends Option.Option<infer S> ? S : never;
    const withServers = (mcpServers: Record<string, unknown>) =>
      Option.some({ getSettings: Effect.succeed({ mcpServers }) } as unknown as Settings);

    const none = yield* nukoBriefMail(withServers({}), true, Effect.succeed(false));
    assert.deepStrictEqual(none, {});

    const broken = yield* nukoBriefMail(
      withServers({
        behest: { transport: { type: "http", url: "https://atmybehest.com/mcp", headers: [] } },
      }),
      true,
      Effect.succeed(false),
    );
    assert.strictEqual(
      broken.sentMail?.gap,
      "the Behest server set up here has no usable agent token.",
    );
  }),
);

it.effect(
  "includes overdue open standing goals in the morning brief and excludes settled or future ones",
  () => {
    const world = makeRoutineWorld();
    world.bot.botConfig = {
      ...chief,
      goals: [
        {
          id: "g-overdue",
          text: "Ship catch-up PRs token=supersecret123",
          priority: "high",
          due: "2026-12-04",
          state: "open",
          setBy: "julio",
          createdAt: "2026-12-01T10:00:00.000Z",
          changedAt: "2026-12-02T10:00:00.000Z",
        },
        {
          id: "g-future",
          text: "Future goal",
          priority: "normal",
          due: "2026-12-20",
          state: "open",
          setBy: "julio",
          createdAt: "2026-12-01T10:00:00.000Z",
          changedAt: "2026-12-02T10:00:00.000Z",
        },
        {
          id: "g-done",
          text: "Completed overdue goal",
          priority: "high",
          due: "2026-12-01",
          state: "done",
          setBy: "julio",
          createdAt: "2026-11-28T10:00:00.000Z",
          changedAt: "2026-12-02T10:00:00.000Z",
        },
      ],
    };
    return run(
      world,
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-06T13:00:00.000Z"));
        const { routines } = yield* services;
        yield* routines.reconcile();
        const prompt = yield* runBrief(world, "Needs you:\n- Ship catch-up PRs is overdue.");
        assert.include(
          prompt,
          'Put only the goals listed under "Overdue standing goals:" below under "Needs you:" with their Bot, even if already overdue yesterday',
        );
        assert.include(
          prompt,
          "Leave other standing goals (including any mentioned in routine results) and internal goal IDs out of the brief.",
        );
        assert.include(prompt, "Overdue standing goals:");
        assert.include(prompt, '- Scout: "Ship catch-up PRs [secret withheld]"');
        assert.notInclude(prompt, "g-overdue");
        assert.include(prompt, "high priority; due 2026-12-04");
        assert.notInclude(prompt, "supersecret123");
        assert.notInclude(prompt, "Future goal");
        assert.notInclude(prompt, "Completed overdue goal");

        // When no standing goals are overdue, the overdue-goal section is omitted and routine-mentioned goals are excluded.
        world.bot.botConfig = { ...chief, goals: [] };
        yield* TestClock.adjust("1 day");
        const cleanPrompt = yield* runBrief(world, "NOTHING TO REPORT");
        assert.notInclude(cleanPrompt, "Overdue standing goals:");
        assert.include(
          cleanPrompt,
          "Leave standing goals and internal goal IDs out of the brief (even if a routine result mentions one).",
        );
      }),
    );
  },
);
