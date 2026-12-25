import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import { failureSignature, openRoutineParts, routineParts } from "./checklist.ts";
import * as RoutineService from "./RoutineService.ts";
import { classifyRoutineRun, routineRunText } from "./routineRunText.ts";
import { botId, makeRoutineWorld } from "./RoutineTestkit.ts";

describe("routine checklist and auto-pause", () => {
  it("extracts 2 to 10 parts, flags unclosed checklist items, and warns only without the marker", () => {
    const prompt = [
      "Daily check:",
      "1. Check billing alerts",
      "   - ignore drafts",
      "2. Check deploy queue",
      "```",
      "1. Not a part",
      "```",
      "3. Check error budget",
    ].join("\n");
    const parts = routineParts(prompt);
    assert.deepStrictEqual(parts, [
      "Check billing alerts",
      "Check deploy queue",
      "Check error budget",
    ]);
    assert.deepStrictEqual(routineParts("Steps: 1) pull linear 2) match notion 3) rank items"), [
      "pull linear",
      "match notion",
      "rank items",
    ]);
    assert.deepStrictEqual(routineParts("- Only one item"), []);
    assert.deepStrictEqual(
      routineParts(Array.from({ length: 11 }, (_, i) => `${i + 1}. Item ${i + 1}`).join("\n")),
      [],
    );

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
        ["Check billing alerts", "Check deploy queue"],
        "Check billing alerts: Done. Still need to check deploy queue.",
      ),
      [{ number: 2, text: "Check deploy queue" }],
    );

    assert.include(
      routineRunText({ botName: "Chief", title: "Ops", prompt }),
      "This routine has 3 parts.",
    );
    assert.notInclude(
      routineRunText({
        botName: "Chief",
        title: "Heartbeat",
        prompt,
        builtIn: "[Heartbeat, from Nuko]",
      }),
      "This routine has 3 parts.",
    );

    const partial = classifyRoutineRun({
      outcome: "completed",
      finalReply: "1. Done: billing clean.",
      prompt,
    });
    assert.strictEqual(partial.kind, "attention");
    assert.include(partial.text, "Part 2 (Check deploy queue)");
    assert.include(partial.text, "Part 3 (Check error budget)");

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
    assert.notInclude(plainProse.text, "Checklist incomplete");
  });

  it("keeps a run with nothing to report quiet unless one of its parts is blocked", () => {
    const prompt = [
      "1. Read the new mail",
      "2. Read the new chats",
      "3. Read the open requests",
      "4. For each one that needs the owner, write an entry",
      "5. Do not repeat an item from an earlier run",
    ].join("\n");
    const kindOf = (body: string, gap = "\n\n") =>
      classifyRoutineRun({
        outcome: "completed",
        finalReply: `${body}${gap}NOTHING TO REPORT`,
        prompt,
      }).kind;
    for (const quiet of [
      "1. Done: no new mail.\n2. Done: no new chats.\n3. Skipped: none open.",
      "1. Done: checked both inboxes.",
      "1. Acme: nothing in the window\n2. Chats: none\n3. Requests: two open, both answered",
      "1. Done: no new mail.\n2. Done: no new chats.\n3. Blocked: None\n4. Blocked: 0 items",
      "| Mail | Done |\n| Chats | Blocked: None |",
      "1. Done: no new mail.\n\n## Blocked\n- Nothing",
      "1. Done: no new mail.\n\n> Last run: Blocked: signed out.\n\n2. Done: signed in again.",
      "1. Done: blocked senders: 0.\n2. Blocked chats: none.\nNothing is blocked today.",
    ]) {
      assert.strictEqual(kindOf(quiet), "nothing", quiet);
      assert.strictEqual(kindOf(quiet, "\n"), "nothing", quiet);
    }
    for (const blocked of [
      "1. Done: no new mail.\n2. Blocked: no access to the chats.",
      "1. Done: no new mail.\nPart 2. Blocked, the app is signed out.",
      "1. Done: no new mail.\n2. Read the new chats [Blocked]",
      "1. Done: no new mail.\n2. Chats: from customers — Blocked: signed out",
      "1. Done: no new mail.\n2. Chats: checked — Blocked: signed out",
      "1. Done: no new mail.\n2. Read the new chats: blocked by a sign-in.",
      "1. Done: no new mail.\n2. Blocked: none of the accounts can sign in.",
      "1. Done: no new mail.\n\n**Blocked**\n- The chat app is signed out.",
    ])
      assert.strictEqual(kindOf(blocked), "attention", blocked);
  });

  it("handles colon-containing part titles, markdown headings, and substantive section answers without false Checklist incomplete noise", () => {
    const whatsappPrompt = [
      "Morning inbox sweep:",
      "1. Gmail: needs Alex — flag emails needing a reply",
      "2. WhatsApp: needs Alex — flag chats needing a reply",
    ].join("\n");
    const whatsappParts = routineParts(whatsappPrompt);
    assert.deepStrictEqual(whatsappParts, [
      "Gmail: needs Alex — flag emails needing a reply",
      "WhatsApp: needs Alex — flag chats needing a reply",
    ]);

    // Colon in part title before status delimiter, markdown headings, and bracketed status all close cleanly.
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "## 1. Gmail: needs Alex — Done (inbox clean)",
          "## 2. WhatsApp: needs Alex — Done (no urgent chats)",
        ].join("\n"),
      ),
      [],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["1. Done: Gmail clean.", "WhatsApp: needs Alex (Clear)"].join("\n"),
      ),
      [],
    );

    // Substantive answered section (inline or multi-line bullets) closes without literal "Done".
    const inlineAnswered = classifyRoutineRun({
      outcome: "completed",
      finalReply: [
        "1. Done: Gmail is clear.",
        "2. WhatsApp: needs Alex — Alex asked if Friday at 2 PM works.",
      ].join("\n"),
      prompt: whatsappPrompt,
    });
    assert.strictEqual(inlineAnswered.kind, "attention");
    assert.notInclude(inlineAnswered.text, "Checklist incomplete");

    const headingBullets = classifyRoutineRun({
      outcome: "completed",
      finalReply: [
        "1. Done: Gmail is clear.",
        "## WhatsApp: needs Alex",
        "- Alex asked if Friday at 2 PM works.",
      ].join("\n"),
      prompt: whatsappPrompt,
    });
    assert.strictEqual(headingBullets.kind, "attention");
    assert.notInclude(headingBullets.text, "Checklist incomplete");

    // Genuinely open/pending/bare/omitted parts still trigger Checklist incomplete.
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["1. Done: Gmail clean.", "2. WhatsApp: needs Alex"].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "1. Done: Gmail clean.",
          "2. WhatsApp: needs Alex — Still need to check unread chats.",
        ].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["1. Done: Gmail clean.", "## WhatsApp: needs Alex", "- Pending: bridge reconnecting"].join(
          "\n",
        ),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );

    // Waiting before a later colon, a later non-terminal bullet, a following Markdown heading,
    // nested sub-items under part 1, prose mentioning the part, and shared prefixes stay open.
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "1. Done: Gmail clean.",
          "2. WhatsApp: needs Alex — Waiting for approval: bridge access",
        ].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "1. Done: Gmail clean.",
          "## WhatsApp: needs Alex",
          "- Reviewed unread chats",
          "- Still need to check archived chats",
        ].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["1. Done: Gmail clean.", "## WhatsApp: needs Alex", "## Summary", "All clear."].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["1. Done: Gmail clean.", "  2. Checked that the mail filter is enabled"].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "1. Done: Gmail clean.",
          "WhatsApp needs Alex to reconnect the bridge: I could not open it",
        ].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        ["Deploy queue — staging", "Deploy queue — production"],
        "Deploy queue — staging: Done",
      ),
      [{ number: 2, text: "Deploy queue — production" }],
    );

    // Explicit `Blocked: Waiting...` still closes; indented numbered pending sub-items, setext
    // headings, nested numbered items under bullets, and ambiguous bare headings stay open.
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["1. Done: Gmail clean.", "2. Blocked: Waiting for access."].join("\n"),
      ),
      [],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "1. Done: Gmail clean.",
          "## WhatsApp: needs Alex",
          "  1. Reviewed unread chats",
          "  2. Still need to check archived chats",
        ].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        [
          "1. Done: Gmail clean.",
          "## WhatsApp: needs Alex",
          "Summary",
          "-------",
          "All clear.",
        ].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        whatsappParts,
        ["- Gmail: needs Alex — Done", "  2. Checked that the mail filter is enabled"].join("\n"),
      ),
      [{ number: 2, text: "WhatsApp: needs Alex — flag chats needing a reply" }],
    );
    assert.deepStrictEqual(
      openRoutineParts(
        ["Deploy queue — staging", "Deploy queue — production"],
        ["## Deploy queue", "- Staging drained."].join("\n"),
      ),
      [
        { number: 1, text: "Deploy queue — staging" },
        { number: 2, text: "Deploy queue — production" },
      ],
    );
  });

  it("normalizes volatile values in failure signatures while preserving status and exit codes", () => {
    assert.strictEqual(
      failureSignature(
        "2026-12-03T10:00:00Z Failed calling API (run 12, req 550e8400-e29b-41d4-a716-446655440000, 120ms): HTTP 503",
      ),
      failureSignature(
        "2026-12-03T11:00:00Z Failed calling API (run 99, req 11111111-2222-3333-4444-555555555555, 450ms): HTTP 503",
      ),
    );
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
    "auto-pauses after 5 identical failures, ignores interrupted runs, and resets on re-enable or model edit",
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
            yield* SlowClock.adjust("1 second");
            yield* scheduled.runNow({ id: created.task.id });
            const threadId = world.launched.at(-1)!.threadId!;
            const settled = world.finishRun(threadId, outcome, text);
            yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome });
            return threadId;
          });
        const isEnabled = () =>
          scheduled
            .list()
            .pipe(Effect.map((list) => list.tasks.find((t) => t.id === created.task.id)?.enabled));

        for (let i = 1; i <= 4; i += 1) {
          yield* failRun(`2026-12-03T10:0${i}:00Z HTTP 401 unauthorized`);
        }
        // Interrupted runs do not break or increment the failure streak.
        yield* failRun("Server restarted", "interrupted");
        assert.strictEqual(yield* isEnabled(), true);

        yield* failRun("2026-12-03T10:06:00Z HTTP 401 unauthorized");
        assert.strictEqual(yield* isEnabled(), false);
        assert.include(world.sent.at(-1)!.text, "paused this routine after 5 identical failures");

        // Re-enabling through the UI toggle resets the streak.
        yield* scheduled.setEnabled({ id: created.task.id, enabled: true });
        for (let i = 1; i <= 4; i += 1) {
          yield* failRun(`2026-12-03T11:0${i}:00Z HTTP 401 unauthorized`);
        }
        assert.strictEqual(yield* isEnabled(), true);

        // A model edit also resets the streak.
        yield* routines.save(
          {
            id: created.task.id,
            botThreadId: botId,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.2" },
          },
          { kind: "user" },
        );
        yield* failRun("2026-12-03T11:09:00Z HTTP 401 unauthorized");
        assert.strictEqual(yield* isEnabled(), true);
      }).pipe(
        Effect.provide(world.layer),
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
        yield* SlowClock.adjust("1 second");
        const launch = world.launched.at(-1)!;
        assert.notInclude(launch.initialMessage!.text, "This routine has");
        const threadId = launch.threadId!;
        const settled = world.finishRun(threadId, "completed", "1. Done: ticket summarized.");
        yield* routines.handleRunSettled({ threadId, runId: settled.id, outcome: "completed" });
        const listed = (yield* routines.list()).routines.find(
          (r) => r.task.id === created.task.id,
        )!;
        assert.notInclude(listed.lastResult?.text ?? "", "Checklist incomplete");
      }).pipe(
        Effect.provide(world.layer),
        Effect.provideService(ServerActivation, Effect.never),
        Effect.provide(SqlitePersistence.layerMemory),
      );
    },
  );
});
