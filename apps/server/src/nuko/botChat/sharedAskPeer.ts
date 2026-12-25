import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NukoBotQuestionAnswer,
  NukoBotQuestionId,
  NukoBotQuestionOption,
} from "@t3tools/contracts/nuko/botChat";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { mcpFailure } from "../mcpHelpers.ts";
import { type NukoSubjectCard, nukoSubjectCardFirst } from "./askSource.ts";
import { NukoBotChat, type NukoStoredQuestion, nukoSubjectCardOf } from "./BotChatService.ts";

const SharedCard = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId),
  machine: Schema.optional(Schema.String),
  questionId: Schema.String,
  owner: Schema.String,
});

export const NukoSubjectCardSchema = Schema.Struct({
  questionId: Schema.String,
  owner: Schema.String,
  createdAt: Schema.String,
  status: Schema.Literals(["open", "answered", "closed"]),
  question: Schema.String,
  options: Schema.Array(NukoBotQuestionOption),
  multiSelect: Schema.Boolean,
  answer: Schema.optional(NukoBotQuestionAnswer),
  answerSource: Schema.optional(Schema.Literals(["web", "mobile"])),
  answeredBy: Schema.optional(
    Schema.Struct({
      botThreadId: ThreadId,
      name: Schema.String,
    }),
  ),
  closing: Schema.optional(
    Schema.Struct({
      by: Schema.Literals(["owner", "bot"]),
      reason: Schema.optional(Schema.String),
    }),
  ),
  movedTo: Schema.optional(SharedCard),
  answeredAt: Schema.optional(Schema.String),
});

const PeerParameters = Schema.Struct({
  action: Schema.Literals(["find", "read", "offer"]),
  /** find, offer: the subject's key (`nukoSubjectKey`). */
  subject: Schema.optional(Schema.String.check(Schema.isMaxLength(600))),
  /** read: the card here. */
  questionId: Schema.optional(NukoBotQuestionId),
  /** offer: the caller's card about `subject`. */
  card: Schema.optional(NukoSubjectCardSchema),
});
export type NukoPeerSharedAskParameters = typeof PeerParameters.Type;

/** The Bot on a linked machine that calls, as its machine forwards the call. */
const peerSender = (scope: McpInvocationContext.McpInvocationScope | undefined) => {
  const client = scope?.client;
  return scope?.thread === undefined &&
    client?.linked === true &&
    client.peerEnvironmentId !== undefined &&
    client.senderThread?.environmentId === client.peerEnvironmentId
    ? { client, sender: client.senderThread }
    : undefined;
};

/**
 * One card per outside subject across linked machines. A linked machine's Bot about to ask the owner
 * about an email or issue finds or reads a card here; a machine with a card offers it here, so
 * Bots here follow it even with no link back, and one of two cards asked at once gives way.
 */
export const NukoPeerSharedAsk = Tool.make("t3_bot_linked_shared_ask", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Find or read a question card here about the subject a Bot on your machine asks {{owner}} about, or offer your machine's card about it.",
  parameters: PeerParameters,
  success: Schema.Struct({
    card: Schema.optional(NukoSubjectCardSchema),
    /** offer: this machine's card comes first; the offered card should give way to it. */
    standing: Schema.optional(NukoSubjectCardSchema),
  }),
}).annotate(McpSchema.EnabledWhen, () => {
  const fiber = Fiber.getCurrent();
  return (
    peerSender(
      fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext),
    ) !== undefined
  );
});

export const nukoPeerSharedAskAction = Effect.fn("Nuko.peerSharedAsk")(function* (
  input: NukoPeerSharedAskParameters,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const peer = peerSender(scope);
  if (peer === undefined) {
    return yield* mcpFailure("Only a linked machine's Bot shares cards here.", "capability_denied");
  }
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return yield* mcpFailure("This server cannot show question cards.");
  const subjects = chat.value.subjects;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const unreadable = () =>
    mcpFailure("The question cards here could not be read.", "orchestration_error");
  const wireOf = Effect.fnUntraced(function* (question: NukoStoredQuestion) {
    const shell = yield* threads
      .getThreadShell(question.botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    return nukoSubjectCardOf(question, shell?.title ?? "another Bot");
  });
  const subject = () =>
    input.subject?.startsWith("subject:") === true
      ? Effect.succeed(input.subject)
      : Effect.fail(mcpFailure("Give the subject's key."));
  switch (input.action) {
    case "find": {
      const card = yield* subjects.card(yield* subject()).pipe(Effect.mapError(unreadable));
      if (card === null) return {};
      if (card.status === "open") {
        const owner = yield* threads
          .getThreadShell(card.botThreadId)
          .pipe(Effect.orElseSucceed(() => undefined));
        // Its Bot was archived or removed: the card can never be answered.
        if (
          owner === null ||
          (owner !== undefined &&
            ((owner.deletedAt ?? null) !== null || (owner.archivedAt ?? null) !== null))
        ) {
          yield* subjects.retire(card.questionId).pipe(Effect.mapError(unreadable));
          return {};
        }
      }
      return { card: yield* wireOf(card) };
    }
    case "read": {
      if (input.questionId === undefined) return yield* mcpFailure("Give the card's questionId.");
      const card = yield* subjects.cardById(input.questionId).pipe(Effect.mapError(unreadable));
      return card === null ? {} : { card: yield* wireOf(card) };
    }
    case "offer": {
      const key = yield* subject();
      const offered = input.card as NukoSubjectCard | undefined;
      if (offered === undefined) return yield* mcpFailure("Give the card you offer.");
      const from = peer.sender.environmentId;
      const links = yield* Effect.serviceOption(PeerLinks);
      const link = Option.isNone(links)
        ? Option.none()
        : yield* links.value.get(from).pipe(Effect.orElseSucceed(Option.none));
      const machine = Option.isSome(link) ? link.value.label : peer.client.label;
      // A kept copy can carry the owner's answer to Bots here, so only a link that may change this
      // machine leaves one; a read-only link only learns which card stands.
      const readOnly = peer.client.access === "read-only";
      if (!readOnly) {
        yield* subjects
          .mirror({ environmentId: from, machine, card: offered }, key)
          .pipe(Effect.mapError(unreadable));
      }
      const mine = yield* subjects.card(key).pipe(Effect.mapError(unreadable));
      if (mine === null || offered.status === "closed") return {};
      const own = yield* wireOf(mine);
      const theirsFirst = nukoSubjectCardFirst(
        { ...offered, order: `${from}:${offered.questionId}` },
        { ...own, order: `${scope.environmentId}:${own.questionId}` },
      );
      if (!theirsFirst) return offered.status === "open" ? { standing: own } : {};
      if (readOnly) {
        // A read-only link may not close a card here. With a live link back, this machine's own
        // offer there makes its card give way; with none, the offered card gives way instead.
        const linkBack =
          Option.isSome(link) && DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now);
        return !linkBack && offered.status === "open" ? { standing: own } : {};
      }
      if (own.status === "open") {
        yield* subjects
          .yieldTo(own.questionId, {
            environmentId: from,
            machine,
            questionId: offered.questionId,
            owner: offered.owner,
          })
          .pipe(Effect.mapError(unreadable));
      }
      return {};
    }
  }
});

export const nukoPeerSharedAskHandler = McpToolAccess.reads(nukoPeerSharedAskAction);
