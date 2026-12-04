import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ScheduledTaskError, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { failureSignature, openRoutineParts, routineParts } from "./checklist.ts";
import * as RoutineService from "./RoutineService.ts";
import { classifyRoutineRun, routineRunText } from "./routineRunText.ts";
import { insertOccurrence } from "./routineStore.ts";
import { botId, commandFor, makeRoutineWorld } from "./RoutineTestkit.ts";

describe("routine checklist and auto-pause", () => {
  it("extracts 2 to 10 top-level parts from lists and inline steps while ignoring code fences", () => {
    const prompt = [
      "Daily check:",
      "1. Check open pull requests",
      "   - ignore drafts",
      "2. Review CI logs",
      "```",
      "1. Not a part",
      "2. Also in code",
      "```",
      "3. Summarize blockers",
    ].join("\n");
    assert.deepStrictEqual(routineParts(prompt), [
      "Check open pull requests",
      "Review CI logs",
      "Summarize blockers",
    ]);

    assert.deepStrictEqual(
      routineParts("Steps: 1) pull linear cycle 2) match notion page 3) rank items"),
      ["pull linear cycle", "match notion page", "rank items"],
    );
    assert.deepStrictEqual(
      routineParts("1) pull linear cycle 2) match notion page 3) rank items"),
      ["pull linear cycle", "match notion page", "rank items"],
    );
    // Single item or >10 items returns empty.
    assert.deepStrictEqual(routineParts("- Only one item"), []);
    const tooMany = Array.from({ length: 11 }, (_, i) => `${i + 1}. Item ${i + 1}`).join("\n");
    assert.deepStrictEqual(routineParts(tooMany), []);
  });

  it("identifies unclosed parts strictly by status position, rejects partial silence, and preserves warning when clipping", () => {
    const prompt = "1. Check billing alerts\n2. Check deploy queue\n3. Check error budget";
    const parts = routineParts(prompt);
    assert.deepStrictEqual(
      openRoutineParts(
        parts,
        [
          "1. Done: billing is clean.",
          "2. Check deploy queue: Waiting for approval. Previous deployment: Done.",
          "3. Pending: waiting for a blocked job.",
        ].join("\n"),
      ),
      [
        { number: 2, text: "Check deploy queue" },
        { number: 3, text: "Check error budget" },
      ],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        parts,
        [
          "1. Done: billing is clean.",
          "2. Check deploy queue: Blocked — API token expired.",
          "3. Pending: waiting for a blocked job.",
        ].join("\n"),
      ),
      [{ number: 3, text: "Check error budget" }],
    );

    // Mentioning another step in the explanation of one closed step (title-first or status-first)
    // must not close the second step.
    assert.deepStrictEqual(
      openRoutineParts(
        ["Check billing alerts", "Check deploy queue"],
        "Check billing alerts: Done. Still need to check deploy queue.",
      ),
      [{ number: 2, text: "Check deploy queue" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        ["Check billing alerts", "Check deploy queue"],
        "Done: Check billing alerts: still need to check deploy queue.",
      ),
      [{ number: 2, text: "Check deploy queue" }],
    );
    // Status-first lines keep colons inside a step title and distinguish steps sharing 30+ chars.
    assert.deepStrictEqual(
      openRoutineParts(
        ["Billing: check alerts", "Check deploy queue"],
        "Done: Billing: check alerts",
      ),
      [{ number: 2, text: "Check deploy queue" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        ["Check billing alerts for team alpha", "Check billing alerts for team beta"],
        "Check billing alerts for team alpha: Done",
      ),
      [{ number: 2, text: "Check billing alerts for team beta" }],
    );
    // Steps longer than 80 characters preserve full text for matching and shorten only display output.
    const longStep =
      "Check all production billing alerts and verify that every pending transaction was reconciled";
    const longParts = routineParts(`1. ${longStep}\n2. Check deploy queue`);
    assert.deepStrictEqual(
      openRoutineParts(longParts, `${longStep}: Done\nCheck deploy queue: Done`),
      [],
    );
    const stillOpen = openRoutineParts(longParts, "Check deploy queue: Done");
    assert.strictEqual(stillOpen.length, 1);
    assert.isAtMost(stillOpen[0]!.text.length, 80);

    // Multi-part framing appears in routineRunText for non-built-in routines only.
    const runText = routineRunText({ botName: "Chief", title: "Ops", prompt });
    assert.include(runText, "This routine has 3 parts.");
    const builtInText = routineRunText({
      botName: "Chief",
      title: "Heartbeat",
      prompt,
      builtIn: "[Heartbeat, from Nuko]",
    });
    assert.notInclude(builtInText, "This routine has 3 parts.");

    // Partial closure flags missing part; plain prose without status markers is untouched.
    const partial = classifyRoutineRun({
      outcome: "completed",
      finalReply: "1. Done: billing clean.\n2. Skipped: no deploys.",
      prompt,
    });
    assert.strictEqual(partial.kind, "attention");
    assert.include(partial.text, "Checklist incomplete");
    assert.include(partial.text, "Part 3 (Check error budget)");

    // Partial checklist reply followed by NOTHING TO REPORT does not go silent.
    const partialSilence = classifyRoutineRun({
      outcome: "completed",
      finalReply: "1. Done: billing clean.\nNOTHING TO REPORT",
      prompt,
    });
    assert.strictEqual(partialSilence.kind, "attention");
    assert.include(partialSilence.text, "Part 2 (Check deploy queue)");
    assert.include(partialSilence.text, "Part 3 (Check error budget)");

    // Long replies reserve space for the incomplete warning so it is never clipped off.
    const longPartial = classifyRoutineRun({
      outcome: "completed",
      finalReply: `1. Done: ${"x".repeat(4_500)}`,
      prompt,
    });
    assert.strictEqual(longPartial.kind, "attention");
    assert.include(longPartial.text, "[Checklist incomplete:");
    assert.isAtMost(longPartial.text.length, 4_000);

    const plainProse = classifyRoutineRun({
      outcome: "completed",
      finalReply: "Everything looks healthy except error budget is at 80%.",
      prompt,
    });
    assert.strictEqual(plainProse.kind, "attention");
    assert.notInclude(plainProse.text, "Checklist incomplete");
  });

  it("normalizes volatile values while preserving status codes, exit codes, and long diagnostic tails", () => {
    const a = failureSignature(
      "2026-12-03T10:00:00Z Failed calling API (run 12, req 550e8400-e29b-41d4-a716-446655440000, 120ms): HTTP 503",
    );
    const b = failureSignature(
      "2026-12-03T11:00:00Z Failed calling API (run 99, req 11111111-2222-3333-4444-555555555555, 450ms): HTTP 503",
    );
    assert.strictEqual(a, b);

    // Distinct status/exit codes and tails past 160 chars must not collide.
    assert.notStrictEqual(
      failureSignature("HTTP 502 Bad Gateway"),
      failureSignature("HTTP 503 Service Unavailable"),
    );
    assert.notStrictEqual(
      failureSignature("Process exited with exit 1"),
      failureSignature("Process exited with exit 2"),
    );
    const prefix = "Error in pipeline: ".repeat(12);
    assert.notStrictEqual(failureSignature(`${prefix}alpha`), failureSignature(`${prefix}beta`));
  });

  it.effect(
    "auto-pauses after 5 identical failures, resets via UI toggle and model edit, ignores replacement double-counts, and keeps auto-pause across schedule approval",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* routines.save(
          { botThreadId: botId, title: "Sync billing", prompt: "Check billing feed." },
          { kind: "user" },
        );

        const failRun = (text: string, outcome: "failed" | "interrupted" = "failed") =>
          Effect.gen(function* () {
            yield* TestClock.adjust("1 second");
            yield* scheduled.runNow({ id: created.task.id });
            const threadId = world.launched.at(-1)!.threadId!;
            const settled = world.finishRun(threadId, outcome, text);
            yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
            return threadId;
          });

        // 4 identical failures; a replacement turn on the 4th occurrence does not double-count to 5.
        const firstThread = yield* failRun("2026-12-03T10:01:00Z HTTP 401 unauthorized");
        yield* failRun("2026-12-03T10:02:00Z HTTP 401 unauthorized");
        yield* failRun("2026-12-03T10:03:00Z HTTP 401 unauthorized");
        const fourthThread = yield* failRun("2026-12-03T10:04:00Z HTTP 401 unauthorized");
        const reportRun = world.startReportRun(fourthThread);
        world.finishRun(fourthThread, "failed", "2026-12-03T10:04:30Z HTTP 401 unauthorized");
        yield* routines.handleRunSettled({
          threadId: fourthThread,
          runId: reportRun.id,
          outcome: "failed",
        });
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );

        // A late successful replacement on occurrence 1 does not clear the 3 newer failures (2..4).
        const oldReport = world.startReportRun(firstThread);
        world.finishRun(firstThread, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({
          threadId: firstThread,
          runId: oldReport.id,
          outcome: "completed",
        });
        // Queue a pending faster schedule before auto-pause.
        yield* routines.save(
          {
            id: created.task.id,
            botThreadId: botId,
            schedule: { type: "interval", everyMs: 600_000 },
          },
          { kind: "bot" },
        );
        // 4th consecutive failure after occurrence 1 recovered, then 1 interrupted run (ignored), then 5th pauses.
        yield* failRun("2026-12-03T10:05:00Z HTTP 401 unauthorized");
        yield* failRun("Server restarted", "interrupted");
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
        yield* failRun("2026-12-03T10:06:00Z HTTP 401 unauthorized");
        const paused = (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id);
        assert.strictEqual(paused?.enabled, false);
        assert.include(world.sent.at(-1)!.text, "paused this routine after 5 identical failures");

        // Approving the pending faster schedule keeps the routine paused.
        const current = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        )!;
        assert.isNotNull(current.pendingChange);
        const decided = yield* routines.decide({
          id: created.task.id,
          approve: true,
          requestId: current.pendingChange!.requestId,
        });
        assert.strictEqual(decided.task.enabled, false);

        // Re-enabling through the UI toggle path (scheduledTasks.setEnabled) resets the streak.
        yield* scheduled.setEnabled({ id: created.task.id, enabled: true });
        yield* failRun("2026-12-03T11:00:00Z HTTP 401 unauthorized");
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );

        // A model-only edit also resets the failure streak.
        for (let i = 1; i <= 3; i += 1) {
          yield* failRun(`2026-12-03T11:0${i}:00Z HTTP 401 unauthorized`);
        }
        yield* routines.save(
          {
            id: created.task.id,
            botThreadId: botId,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.2" },
          },
          { kind: "user" },
        );
        yield* failRun("2026-12-03T11:09:00Z HTTP 401 unauthorized");
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
      }).pipe(
        Effect.provide(world.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "does not send an auto-pause wake while disabling fails, and completes it on reconcile once disabling succeeds",
    () => {
      const world = makeRoutineWorld();
      let blockDisable = false;
      const interceptDisable = Layer.effect(
        ScheduledTaskService.ScheduledTaskService,
        Effect.gen(function* () {
          const base = yield* ScheduledTaskService.ScheduledTaskService;
          return ScheduledTaskService.ScheduledTaskService.of({
            ...base,
            setEnabled: (input) =>
              !input.enabled && blockDisable
                ? Effect.fail(new ScheduledTaskError({ message: "db busy", taskId: input.id }))
                : base.setEnabled(input),
          });
        }),
      );
      const deps = Layer.merge(world.layer, Layer.provide(interceptDisable, world.layer));
      const layer = Layer.merge(deps, Layer.provide(Layer.fresh(RoutineService.layer), deps));
      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* routines.save(
          { botThreadId: botId, title: "Watch API", prompt: "Ping API." },
          { kind: "user" },
        );

        const failRun = (text: string, outcome: "failed" | "interrupted" = "failed") =>
          Effect.gen(function* () {
            yield* TestClock.adjust("1 second");
            yield* scheduled.runNow({ id: created.task.id });
            const threadId = world.launched.at(-1)!.threadId!;
            const settled = world.finishRun(threadId, outcome, text);
            yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
          });

        for (let i = 1; i <= 4; i += 1) {
          yield* failRun(`2026-12-03T10:0${i}:00Z HTTP 500`);
        }
        const wakesBeforeFifth = world.sent.length;
        blockDisable = true;
        yield* failRun("2026-12-03T10:05:00Z HTTP 500");
        yield* routines.reconcile();
        // Disable failed: task is still enabled and no false pause wake was sent.
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
        assert.strictEqual(world.sent.length, wakesBeforeFifth);

        // An interrupted run settling while another run is in flight must preserve the pending pause,
        // and approving a faster schedule while disable is still failing must preserve the pause notice.
        yield* routines.save(
          {
            id: created.task.id,
            botThreadId: botId,
            schedule: { type: "interval", everyMs: 600_000 },
          },
          { kind: "bot" },
        );
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: created.task.id });
        const interruptedThread = world.launched.at(-1)!.threadId!;
        const interruptedRun = world.finishRun(
          interruptedThread,
          "interrupted",
          "Server restarted",
        );
        // Start a 7th in-flight run before settling the 6th interrupted run (breaks transient streak).
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: created.task.id });
        const seventhThread = world.launched.at(-1)!.threadId!;
        yield* routines.handleRunSettled({
          threadId: interruptedThread,
          runId: interruptedRun.id,
          outcome: "interrupted",
        });
        const pendingApproval = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        )!.pendingChange!;
        const decided = yield* routines.decide({
          id: created.task.id,
          approve: true,
          requestId: pendingApproval.requestId,
        });
        assert.strictEqual(decided.task.enabled, false);
        // Even if the 7th in-flight run succeeds while the task is already disabled, the pending
        // pause notice must not be cleared before delivery.
        const seventhRun = world.finishRun(seventhThread, "completed", "NOTHING TO REPORT");
        yield* routines.handleRunSettled({
          threadId: seventhThread,
          runId: seventhRun.id,
          outcome: "completed",
        });
        const wakesAfterInterrupted = world.sent.length;
        // Once disable succeeds, the live background retry completes and delivers the pause wake.
        blockDisable = false;
        yield* TestClock.adjust("15 seconds");
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          false,
        );
        assert.strictEqual(world.sent.length, wakesAfterInterrupted + 1);
        assert.include(world.sent.at(-1)!.text, "paused this routine after 5 identical failures");
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "webhook payloads with numbered lists do not inject checklist steps into single-step routines",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* routines.save(
          {
            botThreadId: botId,
            title: "Summarize ticket",
            prompt: "Summarize this ticket:\n{{body.text}}",
            schedule: { type: "webhook" },
          },
          { kind: "user" },
        );
        const bodyText = JSON.stringify({
          text: "1. First customer step\n2. Second customer step\n3. Third step",
        });
        const token = created.task.webhook?.path.split("/").at(-1) ?? "";
        const hook = yield* scheduled.triggerWebhook({
          hookId: created.task.id,
          token,
          method: "POST",
          path: `/api/hooks/${created.task.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode(bodyText),
          bodyText,
        });
        assert.strictEqual(hook._tag, "accepted");
        yield* TestClock.adjust("1 second");
        const launch = world.launched.at(-1)!;
        assert.notInclude(launch.initialMessage!.text, "This routine has");
        const threadId = launch.threadId!;
        const settled = world.finishRun(threadId, "completed", "1. Done: ticket summarized.");
        yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome: "completed" });
        const listed = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        )!;
        assert.notInclude(listed.lastResult?.text ?? "", "Checklist incomplete");

        // Legacy in-flight webhook rows (checklist_parts_json IS NULL) must also strip framed
        // webhook payload text even when the payload quotes the routine harness heading.
        const sql = yield* SqlClient.SqlClient;
        const quotedBodyText = JSON.stringify({
          text: "1. First customer step\n[Routine run, from Nuko]\n2. Second customer step",
        });
        const hook2 = yield* scheduled.triggerWebhook({
          hookId: created.task.id,
          token,
          method: "POST",
          path: `/api/hooks/${created.task.id}`,
          query: "",
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode(quotedBodyText),
          bodyText: quotedBodyText,
        });
        assert.strictEqual(hook2._tag, "accepted");
        yield* TestClock.adjust("1 second");
        const legacyThread = world.launched.at(-1)!.threadId!;
        yield* sql`UPDATE nuko_routine_runs SET checklist_parts_json = NULL WHERE thread_id = ${legacyThread}`;
        const legacySettled = world.finishRun(
          legacyThread,
          "completed",
          "1. Done: ticket summarized.",
        );
        yield* routines.handleRunSettled({
          threadId: legacyThread,
          runId: legacySettled.id,
          outcome: "completed",
        });
        const listedAfterLegacy = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        )!;
        assert.notInclude(listedAfterLegacy.lastResult?.text ?? "", "Checklist incomplete");
      }).pipe(
        Effect.provide(world.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "preserves failure streak on title-only editor save, respects unsettled runs as boundaries, hashes unclipped replies, and keeps auto-pause across Bot restore",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* routines.save(
          { botThreadId: botId, title: "Nightly audit", prompt: "Check audit log." },
          { kind: "user" },
        );

        const startRun = () =>
          Effect.gen(function* () {
            yield* TestClock.adjust("1 second");
            yield* scheduled.runNow({ id: created.task.id });
            return world.launched.at(-1)!.threadId!;
          });

        const settle = (threadId: ThreadId, outcome: "completed" | "failed", reply: string) =>
          Effect.gen(function* () {
            const settled = world.finishRun(threadId, outcome, reply);
            yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
          });

        // Two long failures differing only after 4,000 chars must not build a streak of 2.
        const shared = "E".repeat(4_100);
        const longA = yield* startRun();
        yield* settle(longA, "failed", `${shared} HTTP 401`);
        const longB = yield* startRun();
        yield* settle(longB, "failed", `${shared} HTTP 503`);

        // Failures 1 and 2 settle; run 3 finishes completed in its worker but settles late;
        // failures 4, 5, 6 settle first: unsettled run 3 blocks bridging 1,2 with 4,5,6.
        for (let i = 0; i < 2; i += 1) {
          const tid = yield* startRun();
          yield* settle(tid, "failed", "HTTP 502 bad gateway");
        }
        const delayedThread = yield* startRun();
        const delayedRun = world.finishRun(delayedThread, "completed", "NOTHING TO REPORT");
        for (let i = 0; i < 3; i += 1) {
          const tid = yield* startRun();
          yield* settle(tid, "failed", "HTTP 502 bad gateway");
        }
        // Still enabled because delayedThread is an unsettled boundary between 2 and 3 failures.
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
        // Settling delayedThread as completed keeps the routine enabled with streak 3 (runs 4..6).
        yield* routines.handleRunSettled({
          threadId: delayedThread,
          runId: delayedRun.id,
          outcome: "completed",
        });
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
        // Editor rename resends unchanged prompt, project, schedule, and enabled=true: streak stays 3.
        const currentTask = (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)!;
        yield* routines.save(
          {
            id: created.task.id,
            botThreadId: botId,
            title: "Nightly audit renamed",
            prompt: currentTask.prompt,
            schedule: currentTask.schedule,
            projectId: currentTask.projectId,
            enabled: true,
          },
          { kind: "user" },
        );
        // 4th failure after delayedThread.
        const fourthAfterMid = yield* startRun();
        yield* settle(fourthAfterMid, "failed", "HTTP 502 bad gateway");
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
        // Start 5th failure, archive Bot while in flight (sets pausedWithBot), then settle 5th -> auto-pauses.
        const fifthAfterMid = yield* startRun();
        world.bot.archivedAt = "2026-12-03T12:00:00.000Z";
        yield* routines.reconcile();
        yield* settle(fifthAfterMid, "failed", "HTTP 502 bad gateway");
        // Restoring the Bot must not re-enable an auto-paused routine.
        world.bot.archivedAt = null;
        yield* routines.reconcile();
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          false,
        );
      }).pipe(
        Effect.provide(world.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "persists updated checklist parts when recovering a lost one-time launch after a prompt edit",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const sql = yield* SqlClient.SqlClient;
        const created = yield* routines.save(
          {
            botThreadId: botId,
            title: "One-time checklist",
            prompt: "1. Check step one\n2. Check step two",
            schedule: { type: "once", runAt: "2030-01-01T00:00:00.000Z" },
          },
          { kind: "user" },
        );
        const lostThread = ThreadId.make("thread:lost-checklist");
        yield* insertOccurrence(sql, {
          occurrenceId: commandFor(created.task.id, "lost-one-time"),
          taskId: created.task.id,
          threadId: lostThread,
          messageId: "msg:lost-one-time",
          state: "launching",
          startedAt: "2026-11-28T00:00:00.000Z",
          checklistParts: ["Check step one", "Check step two"],
        });
        // Add a third step before reconcile recovers the lost launch.
        yield* routines.save(
          {
            id: created.task.id,
            botThreadId: botId,
            prompt: "1. Check step one\n2. Check step two\n3. Check step three",
          },
          { kind: "user" },
        );
        yield* routines.reconcile();
        const relaunched = world.launched.find((launch) => launch.threadId === lostThread)!;
        assert.include(relaunched.initialMessage!.text, "This routine has 3 parts.");
        // Closing only parts 1 and 2 + NOTHING TO REPORT must flag part 3 as missing.
        const settled = world.finishRun(
          lostThread,
          "completed",
          "1. Done: ok\n2. Done: ok\nNOTHING TO REPORT",
        );
        yield* routines.handleRunSettled({
          threadId: lostThread,
          runId: settled.id,
          outcome: "completed",
        });
        const listed = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        )!;
        assert.strictEqual(listed.lastResult?.kind, "attention");
        assert.include(listed.lastResult?.text ?? "", "Part 3 (Check step three)");
      }).pipe(
        Effect.provide(world.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );

  it.effect(
    "auto-pauses and delivers a fresh pause wake when an active 6th run is interrupted after 5 failures",
    () => {
      const world = makeRoutineWorld();
      return Effect.gen(function* () {
        const routines = yield* RoutineService.RoutineService;
        const scheduled = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* routines.save(
          { botThreadId: botId, title: "Delayed 6th", prompt: "Check feed." },
          { kind: "user" },
        );
        for (let i = 1; i <= 4; i += 1) {
          yield* TestClock.adjust("1 second");
          yield* scheduled.runNow({ id: created.task.id });
          const tid = world.launched.at(-1)!.threadId!;
          const run = world.finishRun(tid, "failed", "HTTP 503");
          yield* routines.handleRunSettled({ threadId: tid, runId: run.id, outcome: "failed" });
        }
        // Start run 5 (worker fails, not settled yet) and start run 6 before run 5 settles.
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: created.task.id });
        const fifthThread = world.launched.at(-1)!.threadId!;
        const fifthRun = world.finishRun(fifthThread, "failed", "HTTP 503");
        yield* TestClock.adjust("1 second");
        yield* scheduled.runNow({ id: created.task.id });
        const sixthThread = world.launched.at(-1)!.threadId!;
        // Settle run 5 while run 6 is still active: run 6 blocks auto-pause for now.
        yield* routines.handleRunSettled({
          threadId: fifthThread,
          runId: fifthRun.id,
          outcome: "failed",
        });
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          true,
        );
        const fifthWakeId = world.sent.at(-1)!.commandId;
        // Now run 6 is interrupted: streak recomputes to 5, pausing the routine with a fresh wakeId.
        const sixthRun = world.finishRun(sixthThread, "interrupted", "Server restarted");
        yield* routines.handleRunSettled({
          threadId: sixthThread,
          runId: sixthRun.id,
          outcome: "interrupted",
        });
        assert.strictEqual(
          (yield* scheduled.list()).tasks.find((t) => t.id === created.task.id)?.enabled,
          false,
        );
        assert.notStrictEqual(world.sent.at(-1)!.commandId, fifthWakeId);
        assert.include(world.sent.at(-1)!.text, "paused this routine after 5 identical failures");
      }).pipe(
        Effect.provide(world.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );
});
