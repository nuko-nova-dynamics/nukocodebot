import * as SlowClock from "../../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { nukoDraftEditOf, nukoDraftSendAnswer } from "@t3tools/shared/nuko/draftCard";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach } from "vite-plus/test";

import type { NukoDraftMailPort } from "../behest/draftMail.ts";
import { setNukoOwner } from "../owner.ts";
import type { NukoAskSourcePort } from "./askSource.ts";
import * as NukoBotChat from "./BotChatService.ts";
import { chatLayer, draft, options } from "./questionCards.testkit.ts";
import { makeNukoQuestionDelivery } from "./questions.ts";

beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

const shop = ThreadId.make("bot-shop");
const web = ThreadId.make("bot-web");
const serve = Effect.fnUntraced(function* (ports: {
  readonly sources?: NukoAskSourcePort;
  readonly mail?: NukoDraftMailPort;
}) {
  const chat = yield* NukoBotChat.NukoBotChat;
  const got: Array<{ readonly bot: ThreadId; readonly text: string }> = [];
  const runs = new Map<string, OrchestrationV2Run>();
  const messages = new Map<string, { readonly runId: RunId }>();
  const delivery = yield* makeNukoQuestionDelivery({
    chat,
    projections: {
      findThread: (id) => Effect.succeed({ id, archivedAt: null, deletedAt: null } as never),
      getMessagesById: (_id, ids) =>
        Effect.succeed(
          new Map(ids.flatMap((id) => (messages.has(id) ? [[id, messages.get(id)]] : []))) as never,
        ),
      getRun: (_id, runId) => Effect.succeed(runs.get(runId)),
      findFirstManualContinuation: () => Effect.undefined,
      getThreadRecords: () =>
        Effect.succeed({ runs: [], turnItems: [], providerTurns: [], attempts: [] } as never),
      hasRunInterruptRequest: () => Effect.succeed(false),
    },
    dispatch: (command) =>
      Effect.sync(() => {
        if (command.type === "message.dispatch") {
          got.push({ bot: command.threadId, text: command.text });
          const id = RunId.make(`run-${command.messageId}`);
          messages.set(command.messageId, { runId: id });
          runs.set(id, { id, status: "completed", activeAttemptId: null } as never);
        }
        return { sequence: 1 } as never;
      }),
    continuationPending: () => Effect.succeed(false),
    stopRequestedSince: () => Effect.succeed(false),
    ...(ports.sources === undefined ? {} : { sources: () => ports.sources }),
    ...(ports.mail === undefined ? {} : { mail: () => ports.mail }),
  });
  yield* Effect.forkScoped(delivery.follow);
  const card = (bot: ThreadId, question: string, extra: object = {}) =>
    chat
      .ask({ botThreadId: bot, question, options, runId: null, ...extra })
      .pipe(Effect.map(({ questionId }) => questionId));
  const answered = Effect.fnUntraced(function* (
    bot: ThreadId,
    question: string,
    extra: object = {},
    answer: Parameters<typeof delivery.answer>[0]["answer"] = { option: 0 },
  ) {
    const questionId = yield* card(bot, question, extra);
    yield* delivery.answer({ threadId: bot, questionId, answer, client: "web" });
    yield* SlowClock.adjust("1 second");
    return questionId;
  });
  const { from: _from, ...unsigned } = draft;
  const email = {
    ...unsigned,
    mail: { from: { mailboxId: "mb", address: "alex@acme.example" }, to: ["dana@acme.example"] },
  };
  return {
    chat,
    delivery,
    card,
    answered,
    gotBy: (bot: ThreadId) =>
      got
        .filter((message) => message.bot === bot)
        .map((message) => message.text.split("\n")[0]!.slice(2)),
    answeredForLaptop: (bot: ThreadId, question: string) =>
      answered(bot, question, {
        source: {
          environmentId: EnvironmentId.make("env-laptop"),
          threadId: ThreadId.make("worker"),
          requestId: RuntimeRequestId.make(`request-${question}`),
          title: "Worker",
          questions: [{ id: "q", options }],
        },
      }),
    sentEmail: (bot: ThreadId, question: string) =>
      answered(
        bot,
        question,
        { options: [{ label: "Send" }, { label: "Discard" }], draft: email },
        nukoDraftSendAnswer(email, nukoDraftEditOf(email)),
      ),
  };
});

const laptop = (asleep: () => boolean): NukoAskSourcePort => ({
  read: () => Effect.fail("unreachable"),
  respond: () => Effect.suspend(() => (asleep() ? Effect.never : Effect.void)),
});

const slowMail = (sent: Array<string>): NukoDraftMailPort => ({
  prepare: () => Effect.succeed({ kind: "ready", files: [] }),
  send: (_bot, questionId) =>
    Effect.sync(() => sent.push(questionId)).pipe(
      Effect.andThen(Effect.sleep("29 seconds")),
      Effect.as({ kind: "done" as const, id: "msg" }),
    ),
});

it.effect.each([
  { slow: "a machine that does not respond", ports: { sources: laptop(() => true) } },
  { slow: "a slow email", ports: { mail: slowMail([]) } },
])("$slow behind one Bot's card holds nothing of another Bot's", ({ ports }) =>
  Effect.gen(function* () {
    const server = yield* serve(ports);
    const unsent = yield* server.answered(web, "Move the domain?");
    const stored = yield* server.chat.delivery.find(unsent);
    yield* server.chat.delivery.move(stored!, ["delivered"], "failed");
    const old = yield* server.card(web, "Old card?");
    if (ports.mail === undefined) yield* server.answeredForLaptop(shop, "Turn it on?");
    else yield* server.sentEmail(shop, "Send this to Dana?");
    assert.deepStrictEqual(server.gotBy(shop), []);
    yield* server.answered(web, "Deploy the fix?");
    assert.include(server.gotBy(web), "Deploy the fix?");
    yield* server.delivery.dismiss({ threadId: web, questionId: old });
    const again = yield* server.delivery.retry({ threadId: web, questionId: unsent });
    assert.strictEqual(again.delivery, "delivered");
    assert.deepStrictEqual(server.gotBy(shop), []);
  }).pipe(Effect.scoped, Effect.provide(chatLayer())),
);

it.effect("a Bot gets its answers in the order they were given, also past a sleeping machine", () =>
  Effect.gen(function* () {
    let asleep = true;
    const server = yield* serve({ sources: laptop(() => asleep) });
    yield* server.answeredForLaptop(shop, "Turn it on?");
    yield* server.answered(shop, "Deploy the fix?");
    yield* SlowClock.adjust("2 minutes");
    assert.deepStrictEqual(server.gotBy(shop), []);
    asleep = false;
    yield* SlowClock.adjust("1 minute");
    assert.deepStrictEqual(server.gotBy(shop), ["Turn it on?", "Deploy the fix?"]);
  }).pipe(Effect.scoped, Effect.provide(chatLayer())),
);

it.effect("an email still being sent goes out once, however often the server looks meanwhile", () =>
  Effect.gen(function* () {
    const mails: Array<string> = [];
    const server = yield* serve({ mail: slowMail(mails) });
    const email = yield* server.sentEmail(shop, "Send this to Dana?");
    yield* server.answered(shop, "Deploy the fix?");
    yield* server.answered(web, "Move the domain?");
    yield* server.delivery.reconcile.pipe(Effect.forkScoped);
    yield* SlowClock.adjust("2 minutes");
    assert.deepStrictEqual(mails, [email]);
    assert.strictEqual((yield* server.chat.delivery.find(email))?.mailState, "sent");
    assert.deepStrictEqual(server.gotBy(shop), ["Send this to Dana?", "Deploy the fix?"]);
  }).pipe(Effect.scoped, Effect.provide(chatLayer())),
);
