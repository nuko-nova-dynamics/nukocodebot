import { assert, it } from "@effect/vitest";
import { EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoBotMessageListOnly } from "@t3tools/contracts/nuko/notifications";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { Step } from "../../../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import {
  makeNukoPushOutboxDeliverer,
  makeNukoUserDeliveryProcessor,
} from "../../notifications/userDeliveryOutbox.ts";
import { buildNukoPushDelivery } from "../../push/events.ts";
import {
  answers,
  createsBots,
  ownerJoins,
  ownerStarts,
  routineStarts,
  savedBeforeTheUpdate,
  savesMemoryOf,
} from "./ownerChat.testkit.ts";

const guide = Thread.ref("bot-guide");

type Nested = Steps | ReadonlyArray<Nested>;
const flat = (steps: Nested): ReadonlyArray<Step> =>
  Array.isArray(steps) ? steps.flatMap(flat) : [steps as Step];
const story = (name: string, ...steps: ReadonlyArray<Nested>) =>
  Story.make({ name, openEnded: true })(...flat(steps));

const assertPhoneAlerts = (bot: ThreadId, expected: ReadonlyArray<string>): Steps =>
  Story.perform(
    `the phone alerts ${JSON.stringify(expected)}`,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const engine = yield* Orchestrator.OrchestratorV2;
      const alerts: Array<string | undefined> = [];
      yield* makeNukoUserDeliveryProcessor({ sql, engine, projections }).flush();
      yield* makeNukoPushOutboxDeliverer({
        sql,
        environmentId: EnvironmentId.make("env:home"),
        projections,
        buildDelivery: buildNukoPushDelivery,
        listTargets: () => Effect.succeed([{ token: "phone", registeredAt: 0 }]),
        sendToTarget: (_target, delivery) =>
          Effect.sync(() => {
            if (delivery.kind === "alert") alerts.push(delivery.payload.aps.alert.body);
            return { status: "sent" as const };
          }),
      }).flush();
      assert.deepStrictEqual(alerts, [...expected]);
    }),
  );

const assertUnreadMark = (bot: ThreadId, expected: "none" | "list only" | "alerts"): Steps =>
  Story.perform(
    `the unread mark: ${expected}`,
    Effect.gen(function* () {
      const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadShell(bot);
      const config = shell?.botConfig;
      assert.strictEqual(
        config?.messagedAt === undefined
          ? "none"
          : nukoBotMessageListOnly(config)
            ? "list only"
            : "alerts",
        expected,
      );
    }),
  );

const assertPreview = (bot: ThreadId, expected: string): Steps =>
  Story.perform(
    `the notification quotes ${JSON.stringify(expected)}`,
    Effect.gen(function* () {
      const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadShell(bot);
      assert.strictEqual(shell?.botConfig?.messagePreview, expected);
    }),
  );

const wakeStarts = (messageId: string): ReadonlyArray<Steps> => [
  Story.when(
    Thread.send(guide, "Look around.", {
      messageId,
      createdBy: "agent",
      creationSource: "server",
    }),
  ),
  Story.turnStarts(guide),
];
const writes = (
  phase: "commentary" | "partial_answer" | "final_answer",
  id: string,
  text: string,
) =>
  Story.emit(
    Provider.turnItem(guide, {
      id: `item-${id}`,
      type: "assistant_message",
      status: "completed",
      messageId: MessageId.make(`message-${id}`),
      text,
      streaming: false,
      phase,
    }),
  );
const marksWorkReported = Story.emit(
  Provider.toolCompleted(guide, {
    toolName: "mcp__t3-code__t3_bot_open_work_reported",
    input: { id: "work-1" },
    output: { ok: true },
  }),
);
const sendsToOwner = (text: string) =>
  Story.emit(
    Provider.toolCompleted(guide, {
      toolName: "mcp__t3-code__send_to_user",
      input: { message: text },
      output: { sentMessage: text, message: "Accepted" },
    }),
  );
const listsFinding = (text: string) =>
  Story.emit(
    Provider.toolCompleted(guide, {
      toolName: "mcp__t3-code__send_to_user",
      input: { message: text, listOnly: true },
      output: { sentMessage: text, listOnly: true, message: "Accepted" },
    }),
  );
const ends = Story.emit(Provider.turnCompleted(guide));
const later = Story.advance("1 second");

// Regression for #483
it.effect("#483 keeps a note from before the owner wrote private without the opening too", () =>
  story(
    "note-without-opening",
    createsBots(guide),
    routineStarts(guide, "Check the prices"),
    writes("final_answer", "note", "The supplier wants more, not telling the owner yet."),
    ownerJoins(guide, "Any news?"),
    savedBeforeTheUpdate(guide),
    writes("final_answer", "answer", "Friday at 6 PM."),
    ends,
    assertPhoneAlerts(guide, ["Friday at 6 PM."]),
  ),
);

// Regression for #496
it.effect.each([
  { ends: "a labelled FLUSHED", saved: writes("final_answer", "saved", "FLUSHED") },
  { ends: "a bare FLUSHED", saved: Story.emit(Provider.assistantMessage(guide, "FLUSHED")) },
])("#496 a result that joins a memory save never alerts with $ends", ({ ends: name, saved }) => {
  const printer = Thread.ref("guest-list-printer");
  const resultJoins = [
    createsBots(guide),
    ownerStarts(guide, "Print the guest list"),
    Story.when(Thread.delegate(guide, "Print it", { as: printer, completionWake: "always" })),
    Story.turnStarts(printer),
    answers(guide, "It is printing."),
    assertPhoneAlerts(guide, ["It is printing."]),
    savesMemoryOf(guide),
    answers(printer, "LIST_PRINTED"),
    Story.call(Provider.steerTurn, { threadId: guide, text: /LIST_PRINTED/ }),
    Story.succeed(Provider.steerTurn),
    Story.emit(Provider.steerUpdated(guide, { status: "completed" })),
    writes("commentary", "saving", "Saving what I know."),
    marksWorkReported,
  ];
  return Effect.gen(function* () {
    yield* story(
      `memory-save-${name.replaceAll(" ", "-")}`,
      resultJoins,
      saved,
      ends,
      assertPhoneAlerts(guide, []),
    );
    yield* story(
      `memory-save-answer-${name.replaceAll(" ", "-")}`,
      resultJoins,
      writes("final_answer", "answer", "The list is printed."),
      saved,
      ends,
      assertPhoneAlerts(guide, ["The list is printed."]),
      assertPreview(guide, "The list is printed."),
    );
  });
});

// Regression for fe2699fd0b
it.effect.each([
  ["a heartbeat", "nuko-list-only:routine-wake:1"],
  ["a nightly review", "nuko-list-only:routine-wake:dream:1"],
] as const)(
  "fe2699fd0b alerts once for the answer when the owner writes into %s",
  ([wake, messageId]) =>
    story(
      `writes-into-${wake.replaceAll(" ", "-")}`,
      createsBots(guide),
      wakeStarts(messageId),
      sendsToOwner("Two bills came in."),
      assertPhoneAlerts(guide, []),
      assertUnreadMark(guide, "list only"),
      later,
      ownerJoins(guide, "Any news?"),
      writes("commentary", "answer", "All is paid."),
      marksWorkReported,
      ends,
      assertPhoneAlerts(guide, ["All is paid."]),
      assertUnreadMark(guide, "alerts"),
      assertPhoneAlerts(guide, []),
    ),
);

// Regression for fe2699fd0b
it.effect(
  "fe2699fd0b alerts for a later answer while a card is open, and not for the card's turn",
  () =>
    story(
      "card-open",
      createsBots(guide),
      ownerStarts(guide, "Book the hall"),
      Story.emit(Provider.userInputRequest(guide, { id: "req-hall", responseMode: "message" })),
      answers(guide, "Which day?"),
      assertPhoneAlerts(guide, []),
      later,
      ownerStarts(guide, "What did the printer say?"),
      answers(guide, "The posters are ready."),
      assertPhoneAlerts(guide, ["The posters are ready."]),
      assertPhoneAlerts(guide, []),
    ),
);

// Regression for fe2699fd0b
it.effect("fe2699fd0b alerts for an answer that only a bookkeeping call follows", () =>
  story(
    "bookkeeping",
    createsBots(guide),
    ownerStarts(guide, "Any news?"),
    writes("commentary", "answer", "All is paid."),
    marksWorkReported,
    ends,
    assertPhoneAlerts(guide, ["All is paid."]),
    assertUnreadMark(guide, "alerts"),
  ),
);

// Regression for fe2699fd0b
it.effect(
  "fe2699fd0b keeps commentary of a private turn, and from before the owner joined, silent",
  () =>
    story(
      "private-commentary",
      createsBots(guide),
      routineStarts(guide, "Check the mail"),
      writes("commentary", "private", "The card was declined."),
      marksWorkReported,
      ends,
      later,
      routineStarts(guide, "Check the mail"),
      writes("commentary", "before", "The card was declined again."),
      marksWorkReported,
      ownerJoins(guide, "Thanks"),
      ends,
      assertPhoneAlerts(guide, []),
      assertUnreadMark(guide, "none"),
    ),
);

// Regression for fe2699fd0b
it.effect("fe2699fd0b does not alert for a progress note after the result was sent", () =>
  story(
    "progress-note",
    createsBots(guide),
    ownerStarts(guide, "Is the hall free?"),
    writes("commentary", "note", "Let me check the calendar."),
    later,
    sendsToOwner("The hall is free on Friday."),
    later,
    ends,
    assertPhoneAlerts(guide, ["The hall is free on Friday."]),
  ),
);

// Regression for fe2699fd0b
it.effect("fe2699fd0b keeps what a heartbeat sent silent when its push waits until he writes", () =>
  story(
    "push-waits",
    createsBots(guide),
    wakeStarts("nuko-list-only:routine-wake:1"),
    sendsToOwner("Two bills came in."),
    later,
    ownerJoins(guide, "Any news?"),
    later,
    answers(guide, "All is paid."),
    assertPhoneAlerts(guide, ["All is paid."]),
  ),
);

// Regression for fe2699fd0b
it.effect("fe2699fd0b alerts with the final answer when a partial one follows it", () =>
  story(
    "partial-after-final",
    createsBots(guide),
    ownerStarts(guide, "Any news?"),
    writes("final_answer", "final", "All is paid."),
    writes("partial_answer", "partial", "One more"),
    ends,
    assertPhoneAlerts(guide, ["All is paid."]),
  ),
);

// Regression for 5f34d45382
it.effect("5f34d45382 quotes the answer, not the shorter line after it saved a note", () =>
  story(
    "answer-then-note",
    createsBots(guide),
    ownerStarts(guide, "When does the plumber come?"),
    writes("commentary", "answer", "The plumber comes on Tuesday at 9."),
    marksWorkReported,
    writes("final_answer", "closing", "Saved that."),
    ends,
    assertPhoneAlerts(guide, ["The plumber comes on Tuesday at 9."]),
    assertPreview(guide, "The plumber comes on Tuesday at 9."),
  ),
);

// Regression for fcf1dc71a7
it.effect("fcf1dc71a7 quotes the answer to the owner's follow-up, not the longer one before", () =>
  story(
    "short-follow-up",
    createsBots(guide),
    ownerStarts(guide, "When does the plumber come?"),
    writes("commentary", "answer", "The plumber comes on Tuesday at 9."),
    marksWorkReported,
    ownerJoins(guide, "Does that suit the tenant?"),
    writes("final_answer", "follow-up", "Yes, it does."),
    ends,
    assertPhoneAlerts(guide, ["Yes, it does."]),
    assertPreview(guide, "Yes, it does."),
  ),
);

// Regression for 568f772f18
it.effect.each(["before", "after"] as const)(
  "568f772f18 alerts only for the answer when a listed finding comes %s it",
  (when) => {
    const finding = listsFinding("The disk is 81% full.");
    const answer = writes("final_answer", "answer", "All is paid.");
    return story(
      `listed-finding-${when}`,
      createsBots(guide),
      wakeStarts("nuko-list-only:routine-wake:1"),
      ownerJoins(guide, "Any news?"),
      later,
      when === "before" ? [finding, later, answer] : [answer, later, finding],
      later,
      ends,
      assertPhoneAlerts(guide, ["All is paid."]),
      assertPreview(guide, "All is paid."),
      assertUnreadMark(guide, "alerts"),
    );
  },
);

// Regression for 568f772f18
it.effect("568f772f18 alerts for an answer that only a listed finding follows", () =>
  story(
    "answer-then-finding",
    createsBots(guide),
    ownerStarts(guide, "When does the plumber come?"),
    writes("commentary", "answer", "The plumber comes on Tuesday at 9."),
    later,
    listsFinding("The disk is 81% full."),
    later,
    ends,
    assertPhoneAlerts(guide, ["The plumber comes on Tuesday at 9."]),
    assertPreview(guide, "The plumber comes on Tuesday at 9."),
    assertUnreadMark(guide, "alerts"),
  ),
);
