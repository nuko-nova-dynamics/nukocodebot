import { assert, it } from "@effect/vitest";
import { ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../serverActivation.ts";
import { ensureOpenWorkTable } from "./openWork/openWorkStore.ts";
import { isToolFreeThread } from "./promises/toolFree.ts";
import { NukoGh, NukoGhError } from "./pullRequests/github.ts";
import {
  ensureMorningBriefTable,
  morningBriefRunText,
  morningBriefText,
  nukoBriefReadsMail,
  threadWorkLinks,
  BRIEF_MAIL_NEEDS_CLAUDE,
  withNewBuild,
} from "./morningBrief.ts";
import * as RoutineService from "./routines/RoutineService.ts";
import { botId, makeRoutineWorld } from "./routines/RoutineTestkit.ts";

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

/** Runs the brief now, ends its run with `reply`, and returns its first message. */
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
      assert.isUndefined(yield* briefRoutine, "no chief yet");

      world.bot.botConfig = chief;
      yield* routines.reconcile();
      yield* routines.reconcile();
      // The chief's heartbeat and voice check are made at the same time; only the brief counts here.
      const listed = (yield* routines.list()).routines.filter(
        (routine) => routine.kind !== "heartbeat" && routine.task.title !== "Voice check",
      );
      assert.lengthOf(listed, 1);
      const brief = listed[0]!;
      assert.strictEqual(brief.botThreadId, botId);
      assert.isTrue(brief.task.enabled);
      assert.strictEqual(brief.task.schedule.type, "fixed_time");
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

it.effect("gives the run what waits on Julio, open work and each routine's last result", () => {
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
      assert.include(text, "Write Julio's morning brief.");
      assert.include(text, "Previous brief: none, this is the first.");
      const waits = text.indexOf("Waits on Julio:");
      const work = text.indexOf("Open work:");
      const shipDocs = text.indexOf('- Scout: "Ship docs", ended (failed)');
      assert.isTrue(waits < shipDocs && shipDocs < work, "unreported work waits on Julio");
      const question = text.indexOf('- Scout: "Pick a domain", waiting for an answer');
      assert.isTrue(waits < question && question < work, "a worker's question waits on Julio");
      assert.include(
        text,
        'asks about a worker\'s approval since 2026-11-30T20:00:00.000Z: "Let the worker push to main?"',
      );
      assert.isTrue(text.indexOf('- Scout: "Fix login", running since') > work);
      assert.include(text, '- Scout: "PR queue", last result at');
      assert.include(text, '"Two PRs wait for review."');
      assert.notInclude(text, '"Morning brief", ', "the brief leaves out its own results");
      assert.include(text, "Last night: this server keeps no catch-up or update results.");
      assert.include(text, '- Scout: "Rotate logs", ended (completed) and reported to Julio at');

      // A failed brief never reached Julio, so the next one counts from the last one that did.
      const sent = /Now: (\S+)\./.exec(text)![1]!;
      yield* TestClock.adjust("1 day");
      yield* runBrief(world, "", "failed");
      yield* TestClock.adjust("1 day");
      // Nor did one whose wake never reached the chief.
      world.setDeliverWakes(false);
      yield* runBrief(world, "Needs you: nothing new.");
      world.setDeliverWakes(true);
      yield* TestClock.adjust("1 day");
      assert.include(yield* runBrief(world, "Nothing new."), `Previous brief: ${sent}.`);
    }),
  );
});

const mergedPr = "https://github.com/acme/app/pull/7";
const openPr = "https://github.com/acme/app/pull/9";

/** A Bot whose one running item's thread links `mergedPr`, last synced as still open. */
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

it.effect("shows work whose pull request merged as merged, beside the PRs open right now", () => {
  const world = makeRoutineWorld();
  const calls: Array<ReadonlyArray<string>> = [];
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      withLinkedPullRequest(world);
      yield* routines.reconcile();
      const text = yield* runBrief(world, "Done: Fix login merged.");
      assert.include(
        text,
        `- Scout: "Fix login", running since 2026-12-02T20:00:00.000Z; its pull request ${mergedPr} is merged at 2026-12-03T07:45:00Z, so it is not pending`,
      );
      assert.include(text, "Open PRs right now (Julio's, read from GitHub at");
      assert.include(text, `- ${openPr}, ready (checks passed)`);
      assert.notInclude(text, "Add search", "titles others can edit stay out of the prompt");
      assert.notInclude(text, `${mergedPr} is open`);
      assert.include(text, "Work whose pull request is merged or closed is not pending.");
      assert.deepStrictEqual(calls.at(-1), [
        "pr",
        "view",
        mergedPr,
        "--json",
        "state,mergedAt,closedAt",
      ]);
    }),
    (args) => {
      calls.push(args);
      return Effect.succeed(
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
                      commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
                    },
                  ],
                },
              },
            }),
      );
    },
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
    // An unlink keeps the URL it was linked through.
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
    "an unlinked branch pull request stays unlinked",
  );
  assert.deepStrictEqual(urls({ pullRequests: [], branchPullRequest: ref(8) }), [ref(8).url]);
  assert.deepStrictEqual(urls({ pullRequests: [link(9, "created")], branchPullRequest: ref(8) }), [
    link(9, "created").url,
  ]);
  assert.deepStrictEqual(urls({ linkedPullRequest: ref(5) }), [ref(5).url]);
});

it.effect("says on a Gap line that open pull requests could not be read when gh fails", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      const { routines } = yield* services;
      withLinkedPullRequest(world);
      yield* routines.reconcile();
      const text = yield* runBrief(world, "");
      assert.include(text, "Open PRs right now: could not be read (gh failed: not logged in).");
      assert.include(
        text,
        `its pull request ${mergedPr} is open (GitHub could not be read; this is the thread's last sync)`,
      );
      assert.include(
        morningBriefText({ kind: "nothing", text: "" }, text),
        "Gap: open pull requests could not be read (gh failed: not logged in)",
      );
    }),
    () => Effect.fail(new NukoGhError({ message: "gh failed: not logged in" })),
  );
});

it("labels each routine result with its age and leaves out heartbeat status the previous brief had", () => {
  const routine = (title: string, at: string, heartbeat = true) => ({
    bot: "Nico",
    title,
    paused: false,
    note: null,
    lastResult: { kind: "attention" as const, text: "PR #240 is still pending.", at },
    waitsSince: null,
    heartbeat,
  });
  const text = morningBriefRunText({
    now: "2026-12-03T08:00:00.000Z",
    since: "2026-12-02T08:00:00.000Z",
    bots: [],
    routines: [
      routine("Heartbeat", "2026-12-02T07:00:00.000Z"),
      routine("PR queue", "2026-12-03T05:00:00.000Z"),
      routine("Backups", "2026-12-01T08:00:00.000Z", false),
    ],
    lastNight: null,
  });
  assert.include(
    text,
    '- Nico: "Heartbeat", last result at 2026-12-02T07:00:00.000Z (25 h old): attention, text left out: the previous brief already had it',
  );
  assert.include(
    text,
    '- Nico: "PR queue", last result at 2026-12-03T05:00:00.000Z (3 h old): attention, "PR #240 is still pending."',
  );
  assert.include(
    text,
    '- Nico: "Backups", last result at 2026-12-01T08:00:00.000Z (2 days old): attention, "PR #240 is still pending."',
    "only a heartbeat's old status is left out",
  );
});

it.effect("wakes the chief to send the brief with send_to_user, one line on a quiet day", () => {
  const world = makeRoutineWorld();
  return run(
    world,
    Effect.gen(function* () {
      world.bot.botConfig = chief;
      yield* (yield* services).routines.reconcile();

      yield* runBrief(world, "Needs you: Scout's deploy failed at 3 AM.");
      const wake = world.sent.at(-1)!;
      assert.include(wake.text, "Send it to Julio with send_to_user, as written, in one message.");
      assert.include(wake.text, "Needs you: Scout's deploy failed at 3 AM.");

      yield* TestClock.adjust("1 day");
      yield* runBrief(world, "All quiet.\nNothing changed.\nNOTHING TO REPORT");
      assert.isTrue(
        world.sent
          .at(-1)!
          .text.endsWith("\n\nNothing new since the last brief, and nothing waits on you."),
        "a quiet day sends one line",
      );
    }),
  );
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

it("says how last night ended and lists guest messages as waiting on Julio", () => {
  const night = {
    id: "00000000-0000-0000-0000-000000000000",
    night: "2026-11-30",
    at: "2026-12-01T09:12:00.000Z",
    logPath: "/tmp/log",
    commit: null,
    upstream: { main: null },
  };
  const text = morningBriefRunText({
    now: "2026-12-01T13:00:00.000Z",
    since: "2026-11-30T13:00:00.000Z",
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
    routines: [],
    lastNight: {
      catchUp: { ...night, status: "failed", step: "verify", reason: "Bot tests failed." },
      update: null,
      newBuild: false,
    },
  });
  assert.include(
    text,
    '- Catch-up for the night of 2026-11-30: failed at "verify": Bot tests failed. (at 2026-12-01T09:12:00.000Z).',
  );
  assert.include(text, "- Update: no result recorded.");
  assert.include(
    text,
    "Waits on Julio:\n- Scout: 2 guest message(s) wait to be sent or dismissed.\n\nOpen work:\n- None.",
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
    assert.isFalse(yield* newBuild(update("ok", a)), "the first brief has nothing to compare");
    assert.isFalse(yield* newBuild(update("ok", a)), "main was already installed");
    assert.isFalse(yield* newBuild(update("failed", b)));
    assert.isTrue(yield* newBuild(update("ok", b)));
    const text = morningBriefRunText({
      now: "2026-12-01T13:00:00.000Z",
      since: null,
      bots: [],
      routines: [],
      lastNight: { ...update("ok", b), newBuild: true },
    });
    assert.include(
      text,
      "- Update for the night of 2026-11-30: ok, installed a new build (bbbbbbbbbbbb)",
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it("lists Julio's open promises and the ones he settled, and says how to read sent mail", () => {
  const text = morningBriefRunText({
    now: "2026-12-02T13:00:00.000Z",
    since: null,
    bots: [],
    routines: [],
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
      done: [{ text: "Reply to Marco about the lease", note: "Julio said it is done." }],
    },
    lastNight: null,
  });
  assert.include(
    text,
    '- Promise p1 to Ana: "Send Ana the pricing deck", due 2026-12-04 (said to Nico at 2026-12-01T15:00:00.000Z, [Nico](t3://thread/env-1/bot-nico))',
  );
  assert.include(text, '- "Reply to Marco about the lease": Julio said it is done.');
  assert.include(text, "you need no mail tool");
});

it("gives the brief the mail the server read, with links, and the gap when it could not", () => {
  const base = {
    now: "2026-12-02T13:00:00.000Z",
    since: null,
    bots: [],
    routines: [],
    lastNight: null,
  };
  const text = morningBriefRunText({
    ...base,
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
  });
  assert.include(text, '- "Pricing" ([mail](https://atmybehest.com/threads/thr_ana)):');
  assert.include(
    text,
    "    Julio to Ana Ruiz <ana@ruiz.test> at 2026-11-30T10:00:00.000Z: I'll send the deck by Friday.",
  );
  assert.include(text, "- 2026-12-01T15:00:00Z: Call with Dana");
  const gap = morningBriefRunText({
    ...base,
    sentMail: { threads: [], events: [], gap: "no Behest server is set up on this server." },
  });
  assert.include(
    gap,
    "Julio's sent mail: could not be read (no Behest server is set up on this server.).",
  );
});

it("reads sent mail only for a brief that runs on Claude, and says so otherwise", () => {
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
    sentMail: BRIEF_MAIL_NEEDS_CLAUDE,
  });
  // Even a brief with nothing new tells Julio why his mail was left out.
  assert.include(
    morningBriefText({ kind: "nothing", text: "" }, prompt),
    "sent mail could not be read (it is read only when the morning brief runs on a Claude model",
  );
  // So does a long brief whose own Gap line was clipped off.
  const clipped = morningBriefText({ kind: "attention", text: "Needs you: a lot…" }, prompt);
  assert.include(clipped, "Needs you: a lot…\nGap: sent mail could not be read (it is read only");
  const kept = `Needs you: a lot.\nGap: ${morningBriefText({ kind: "nothing", text: "" }, prompt).split("Gap: ")[1]}`;
  assert.strictEqual(morningBriefText({ kind: "attention", text: kept }, prompt), kept);
  // Written with a capital, it is still there; a full-length brief gives way to fit one message.
  const capital = kept.replace("Gap: sent", "Gap: Sent");
  assert.strictEqual(morningBriefText({ kind: "attention", text: capital }, prompt), capital);
  const full = morningBriefText({ kind: "attention", text: "x".repeat(4_000) }, prompt);
  assert.isAtMost(full.length, 4_000);
  assert.include(full, "…\nGap: sent mail could not be read");
  // A clipped brief keeps every server gap, also one it had written near its end.
  const twoGaps = `${prompt}\nRead only in part (say so on a Gap line):\n- A calendar could not be read (timeout)`;
  const ending = `${"y".repeat(3_900)}\nGap: sent mail could not be read (it is read only`;
  const both = morningBriefText({ kind: "attention", text: ending }, twoGaps);
  assert.isAtMost(both.length, 4_000);
  assert.include(both, "Gap: sent mail could not be read (it is read only when");
  assert.include(both, "Gap: A calendar could not be read (timeout)");
});

it("keeps what the server could not read in a brief that otherwise found nothing", () => {
  const prompt = morningBriefRunText({
    now: "2026-12-02T13:00:00.000Z",
    since: null,
    bots: [],
    routines: [],
    lastNight: null,
    sentMail: {
      threads: [],
      events: [],
      gap: null,
      notes: ["1 sent thread(s) could not be read."],
    },
  });
  assert.strictEqual(
    morningBriefText({ kind: "nothing", text: "" }, prompt),
    "Nothing new since the last brief, and nothing waits on you.\nGap: 1 sent thread(s) could not be read.",
  );
  assert.strictEqual(
    morningBriefText({ kind: "nothing", text: "" }, "no facts"),
    "Nothing new since the last brief, and nothing waits on you.",
  );
});

it("fits a brief one message, keeps the gaps of a failed run, and says how many promises it hid", () => {
  const clipped = morningBriefText({ kind: "attention", text: `${"x".repeat(4_000)}…` }, "");
  assert.strictEqual(clipped.length, 4_000);
  assert.isTrue(clipped.endsWith("…"));

  const prompt = morningBriefRunText({
    now: "2026-12-02T13:00:00.000Z",
    since: null,
    bots: [],
    routines: [],
    lastNight: null,
    promises: { open: [], done: [], notListed: 3 },
    sentMail: { threads: [], events: [], gap: "Behest did not finish within 45 seconds" },
  });
  const failed = morningBriefText({ kind: "failed", text: "The run's turn failed." }, prompt);
  assert.include(failed, "The run's turn failed.");
  assert.include(
    failed,
    "Gap: sent mail could not be read (Behest did not finish within 45 seconds).",
  );
  assert.include(failed, "Gap: 3 more open promise(s) are not in this brief");
});

it("keeps the calendar in a brief whose mail could not be read", () => {
  const text = morningBriefRunText({
    now: "2026-12-02T13:00:00.000Z",
    since: null,
    bots: [],
    routines: [],
    lastNight: null,
    sentMail: {
      threads: [],
      events: [{ title: "Lease signing with Ana", start: "2026-12-01T15:00:00Z" }],
      gap: "Behest could not be read (Behest answered 503.)",
    },
  });
  assert.include(text, "Julio's sent mail: could not be read (Behest could not be read");
  assert.include(text, "- 2026-12-01T15:00:00Z: Lease signing with Ana");
});

it("keeps a server gap the brief wrote at its end when the brief is clipped", () => {
  const prompt = "Julio's sent mail: could not be read (Behest answered 503.).";
  const long = `${"x".repeat(4_100)}\nGap: sent mail could not be read (Behest answered 503.).`;
  const text = morningBriefText({ kind: "attention", text: long }, prompt);
  assert.isAtMost(text.length, 4_000);
  assert.isTrue(text.endsWith("Gap: sent mail could not be read (Behest answered 503.)."));
});
