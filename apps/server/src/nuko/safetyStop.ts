import type {
  Options as ClaudeQueryOptions,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { OrchestrationV2ProviderThread, OrchestrationV2TurnItem } from "@t3tools/contracts";
import type { ProviderAdapterTurnMessage } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { field, text } from "../orchestration-v2/unknownField.ts";

export const NUKO_SAFETY_STOP_CODE = "safety_stop";
export const NUKO_SAFETY_NOTICE_PREFIX = "nuko-safety-stop:";

export const nukoSafetyLine = (item: OrchestrationV2TurnItem): string | undefined => {
  if (item.type === "error")
    return item.failure.code === NUKO_SAFETY_STOP_CODE ? item.failure.message : undefined;
  return item.type === "system_notice" &&
    item.nativeItemRef?.nativeId?.startsWith(NUKO_SAFETY_NOTICE_PREFIX) === true
    ? item.message
    : undefined;
};

export const nukoHadSafetyStop = (items: ReadonlyArray<OrchestrationV2TurnItem>): boolean =>
  items.some((item) => nukoSafetyLine(item) !== undefined);

export function nukoStayOnChosenModel<
  T extends Pick<ClaudeQueryOptions, "settings" | "env" | "extraArgs">,
>(options: T): T {
  const { "fallback-model": _chain, ...extraArgs } = options.extraArgs ?? {};
  return {
    ...options,
    ...(options.extraArgs === undefined ? {} : { extraArgs }),
    ...(typeof options.settings === "string"
      ? {}
      : { settings: { ...options.settings, switchModelsOnFlag: false, fallbackModel: [] } }),
    ...(options.env === undefined
      ? {}
      : {
          env: {
            ...options.env,
            CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
            CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
          },
        }),
  };
}

const decodeSwitch = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literals(["model_refusal_fallback", "model_fallback"]),
    scope: Schema.optional(Schema.String),
    original_model: Schema.String,
    fallback_model: Schema.String,
  }),
);
const decodeRestriction = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literal("informational"),
    model_restriction: Schema.Struct({
      requested_model: Schema.String,
      effective_model: Schema.String,
    }),
  }),
);

export interface NukoModelSwitch {
  readonly from: string;
  readonly to: string;
  readonly flagged: boolean;
}

export function nukoModelSwitch(message: SDKMessage): NukoModelSwitch | undefined {
  const moved = Option.getOrUndefined(decodeSwitch(message));
  if (moved !== undefined) {
    return moved.scope === "local"
      ? undefined
      : {
          from: moved.original_model,
          to: moved.fallback_model,
          flagged: moved.subtype === "model_refusal_fallback",
        };
  }
  const restricted = Option.getOrUndefined(decodeRestriction(message))?.model_restriction;
  return restricted === undefined
    ? undefined
    : { from: restricted.requested_model, to: restricted.effective_model, flagged: false };
}

export const nukoIsSafetyStopResult = (message: SDKResultMessage): boolean =>
  message.is_error && message.stop_reason === "refusal";

export function nukoIsSafetyStopChatter(message: SDKMessage): boolean {
  if (message.type === "assistant") {
    return (
      message.parent_tool_use_id === null &&
      message.message.model === "<synthetic>" &&
      message.message.stop_reason === "refusal"
    );
  }
  return (
    message.type === "system" &&
    (message.subtype === "model_refusal_no_fallback" ||
      (message.subtype === "informational" &&
        (Reflect.get(message, "tag") === "blocked_prompt_withdrawn" ||
          /safeguards stopped the response above/u.test(message.content))))
  );
}

export const nukoClaudeRetriedStop = (message: SDKMessage): boolean =>
  message.type === "user" &&
  message.parent_tool_use_id === null &&
  Reflect.get(message, "refusal_retry") === true;

interface Step {
  readonly messageId: string;
  readonly before: string | undefined;
  readonly first: string;
  readonly turn: number;
  readonly tools: Array<string>;
  last: string;
  joined: boolean;
}

export interface NukoSafetyCut {
  readonly after: "tool" | "message";
  readonly at: string | undefined;
  readonly tools: ReadonlyArray<string>;
  readonly droppedMessage: boolean;
  readonly first: string | undefined;
  readonly refused: ReadonlySet<string>;
}

export interface NukoStepTracker {
  readonly saw: (message: SDKMessage) => void;
  readonly cut: () => NukoSafetyCut;
}

const toolLabel = (name: string, input: unknown): string => {
  const path = typeof input === "object" && input !== null && Reflect.get(input, "file_path");
  return typeof path === "string" && path.length <= 200 ? `${name} ${path}` : name;
};

const promptUuids = (message: SDKMessage): ReadonlyArray<string> => {
  const listed: unknown = Reflect.get(message, "user_message_uuids");
  const one: unknown = Reflect.get(message, "user_message_uuid");
  return (Array.isArray(listed) ? listed : [one]).filter((uuid) => typeof uuid === "string");
};

export function makeNukoStepTracker(): NukoStepTracker {
  const prompts = new Set<string>();
  const refused = new Set<string>();
  let turn = 0;
  let ended = false;
  let tail: string | undefined;
  let step: Step | undefined;
  let previous: { readonly step: Step | undefined; readonly tail: string | undefined } | undefined;
  let streaming: string | undefined;
  const sawPrompt = (uuid: string) => {
    if (prompts.has(uuid)) return;
    prompts.add(uuid);
    if (step?.turn === turn) step.joined = true;
    else tail = uuid;
  };
  const refuse = (messageId: string | undefined) => {
    if (messageId === undefined) return;
    refused.add(messageId);
    if (step?.messageId !== messageId || previous === undefined) return;
    ({ step, tail } = previous);
    previous = undefined;
  };
  return {
    saw: (message) => {
      if (message.type === "result") {
        ended = true;
        return;
      }
      if (
        message.type === "conversation_reset" ||
        (message.type === "system" && message.subtype === "compact_boundary")
      ) {
        tail = undefined;
        step = undefined;
        previous = undefined;
        return;
      }
      if (
        message.type === "system" &&
        (message.subtype === "model_refusal_fallback" ||
          message.subtype === "model_refusal_no_fallback")
      ) {
        refuse(streaming);
        return;
      }
      const opens =
        message.type === "stream_event" || message.type === "assistant" || message.type === "user";
      if (opens && message.parent_tool_use_id !== null) return;
      const named = promptUuids(message);
      if (ended && (opens || named.length > 0)) {
        ended = false;
        turn += 1;
      }
      for (const uuid of named) sawPrompt(uuid);
      if (message.type === "stream_event") {
        if (message.event.type === "message_start") streaming = message.event.message.id;
        if (message.event.type === "message_delta" && message.event.delta.stop_reason === "refusal")
          refuse(streaming);
        return;
      }
      if (message.type === "user") {
        if (message.isSynthetic === true || message.uuid === undefined) return;
        const { content } = message.message;
        if (Array.isArray(content) && content.some((block) => block.type === "tool_result"))
          tail = message.uuid;
        else sawPrompt(message.uuid);
        return;
      }
      if (message.type !== "assistant" || message.message.model === "<synthetic>") return;
      if (message.message.stop_reason === "refusal") refuse(message.message.id);
      if (refused.has(message.message.id)) return;
      if (step?.messageId !== message.message.id) {
        previous = { step, tail };
        step = {
          messageId: message.message.id,
          before: tail,
          first: message.uuid,
          turn,
          tools: [],
          last: message.uuid,
          joined: false,
        };
      }
      step.last = message.uuid;
      tail = message.uuid;
      for (const block of message.message.content) {
        if (block.type === "tool_use") step.tools.push(toolLabel(block.name, block.input));
      }
    },
    cut: () =>
      step !== undefined && step.turn === turn && step.tools.length > 0
        ? {
            after: "tool",
            at: step.before,
            tools: step.tools,
            droppedMessage: step.joined,
            first: step.first,
            refused,
          }
        : {
            after: "message",
            at: step?.last,
            tools: [],
            droppedMessage: false,
            first: undefined,
            refused,
          },
  };
}

export interface NukoSafetyEnd {
  readonly at: string | undefined;
  readonly leaves: "message" | "history" | undefined;
}

export type NukoSafetyPlan =
  | { readonly do: "continue"; readonly at: string | undefined }
  | ({ readonly do: "end" } & NukoSafetyEnd);

export function nukoSafetyPlan(cut: NukoSafetyCut, continued: boolean): NukoSafetyPlan {
  const at = cut.after === "tool" || !continued ? cut.at : undefined;
  return !continued && (at !== undefined || cut.after === "message")
    ? { do: "continue", at }
    : { do: "end", at, leaves: at === undefined ? "history" : undefined };
}

type RemovedSteps = NonNullable<
  NonNullable<OrchestrationV2ProviderThread["nativeMetadata"]>["nukoRemovedSteps"]
>;

export const nukoAddRemoved = (
  earlier: RemovedSteps | undefined,
  removed: RemovedSteps | undefined,
): RemovedSteps | undefined =>
  earlier === undefined || removed === undefined
    ? (removed ?? earlier)
    : {
        tools: [...new Set([...earlier.tools, ...removed.tools])],
        droppedMessage: earlier.droppedMessage || removed.droppedMessage,
      };

export function nukoSafetyThreadFields(
  thread: OrchestrationV2ProviderThread,
  left: {
    readonly end?: NukoSafetyEnd | undefined;
    readonly removed?: RemovedSteps | undefined;
    readonly answered?: boolean;
    readonly noted?: boolean;
  },
): Partial<Pick<OrchestrationV2ProviderThread, "nativeConversationHeadRef" | "nativeMetadata">> {
  const {
    nukoSafetyStop: before,
    nukoRemovedSteps: untold,
    ...metadata
  } = thread.nativeMetadata ?? {};
  const stop = left.end?.leaves ?? (left.answered === true ? undefined : before);
  const removed = nukoAddRemoved(
    left.answered === true && left.noted === true ? undefined : untold,
    left.removed,
  );
  return {
    ...(left.end?.at === undefined
      ? {}
      : {
          nativeConversationHeadRef: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId: left.end.at,
            strength: "weak" as const,
          },
        }),
    ...(stop === before && removed === untold
      ? {}
      : {
          nativeMetadata: {
            ...metadata,
            ...(stop === undefined ? {} : { nukoSafetyStop: stop }),
            ...(removed === undefined ? {} : { nukoRemovedSteps: removed }),
          },
        }),
  };
}

function nukoModelName(model: string): string {
  const match = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2})(?!\d))?/u.exec(model);
  if (match === null) return model;
  const [, family, major, minor] = match;
  return `${family![0]!.toUpperCase()}${family!.slice(1)} ${major}${minor === undefined ? "" : `.${minor}`}`;
}

const stoppedBy = (model: string, what: string) =>
  `${nukoModelName(model)}'s safety filter stopped ${what}. The model did not change.`;

export const nukoSafetyLines = {
  carriedOn: (model: string) =>
    `${stoppedBy(model, "part of this turn")} The thread carried on without that part.`,
  removedStep: (model: string, tools: ReadonlyArray<string>) =>
    `${stoppedBy(model, "this turn")} ${
      tools.length === 0
        ? "The update it stopped on"
        : `The step it stopped on (${tools.join(", ")})`
    } was removed, and the thread is carrying on with the rest.`,
  removedMessage: (model: string) =>
    `${stoppedBy(model, "this message")} The message was left out of the conversation.`,
  removedMessageAgain: (model: string) =>
    `${stoppedBy(model, "this message too")} The earlier conversation was set aside, so your next message starts without it.`,
  ended: (model: string) =>
    `${stoppedBy(model, "this turn again")} It ended here without the stopped part, so you can go on with your next message.`,
  endedSetAside: (model: string) =>
    `${stoppedBy(model, "this turn again")} The earlier conversation was set aside, so your next message starts without it.`,
  endedUnopened: (model: string) =>
    `${stoppedBy(model, "this turn")} The thread could not carry on from there, so send your next message.`,
  cannotRun: (model: string) =>
    `${nukoModelName(model)} could not answer, and this thread does not switch models by itself. Send the message again later, or pick another model.`,
};

export function nukoContinueText(
  cut: NukoSafetyCut,
  background: boolean,
  endedBackgroundWork: boolean,
  untold?: RemovedSteps,
): string {
  if (cut.after === "message" && !background) {
    const note = untold === undefined ? "" : `\n\n${removedNote(untold)}`;
    return `Nuko: the model's safety filter stopped the last message, so it was removed from this conversation. The model did not change. Do not try to get, restate or work around what it held. If earlier work here is unfinished and does not depend on it, carry on with that. In your answer, say in one line that the message was stopped and left out.${note}`;
  }
  const step =
    cut.after === "tool"
      ? `your last step (${cut.tools.join(", ")}). It had already run, and it and its result were removed from this conversation`
      : "a background update, so that update was removed from this conversation";
  return [
    `Nuko: the model's safety filter stopped ${step}. The model did not change.`,
    "Do not repeat it, and do not try to get, restate or work around what it held.",
    "Do everything in the task that does not depend on it.",
    ...(cut.droppedMessage
      ? ["A message that arrived during that step was removed with it: ask for it again."]
      : []),
    ...(endedBackgroundWork
      ? [
          "Background commands and subagents you had running were stopped: start again what you still need.",
        ]
      : []),
    "In your answer, say in one line what you left out.",
  ].join(" ");
}

const SET_ASIDE_NOTE =
  "Nuko: the model's safety filter kept stopping this thread, so the earlier conversation was set aside and you cannot see it. Answer the message above on its own, and ask if you need something from before.";

const removedNote = ({ tools, droppedMessage }: RemovedSteps) =>
  `Nuko: the model's safety filter stopped an earlier turn, so its last steps were removed from this conversation. These had already run: ${tools.join(", ")}. Do not repeat them. If you need to know whether one took effect, check that, without trying to read back what was stopped.${
    droppedMessage
      ? " A message sent during those steps was removed too; its sender was asked to send it again."
      : ""
  }`;

export const nukoWithResend = (line: string, removed: RemovedSteps | undefined) =>
  removed?.droppedMessage === true
    ? `${line} A message sent during that step was removed with it: send it again.`
    : line;

export function nukoWithSafetyNotes(
  message: ProviderAdapterTurnMessage,
  metadata: OrchestrationV2ProviderThread["nativeMetadata"],
): ProviderAdapterTurnMessage {
  const notes = [
    ...(metadata?.nukoSafetyStop === "history" ? [SET_ASIDE_NOTE] : []),
    ...(metadata?.nukoRemovedSteps === undefined ? [] : [removedNote(metadata.nukoRemovedSteps)]),
  ];
  if (notes.length === 0 || message.text.startsWith("/")) return message;
  const added = `\n\n${notes.join("\n\n")}`;
  return {
    ...message,
    text: `${message.text.trimEnd()}${added}`,
    nukoAddedLength: (message.nukoAddedLength ?? 0) + added.length,
  };
}

const parentOf = (entry: unknown) => text(field(entry, "parentUuid"));

export function nukoAcceptedPoint(
  entries: ReadonlyArray<unknown>,
  cut: NukoSafetyCut,
): string | undefined {
  const byUuid = new Map(entries.map((entry) => [text(field(entry, "uuid")), entry]));
  const type = (uuid: string) => field(byUuid.get(uuid), "type");
  const answer = entries.findLast(
    (entry) =>
      field(entry, "type") === "assistant" &&
      field(entry, "isSidechain") !== true &&
      field(field(entry, "message"), "model") !== "<synthetic>" &&
      !cut.refused.has(text(field(field(entry, "message"), "id")) ?? ""),
  );
  const content = field(field(answer, "message"), "content");
  const called =
    Array.isArray(content) && content.some((block) => field(block, "type") === "tool_use");
  let at =
    cut.first !== undefined
      ? parentOf(byUuid.get(cut.first))
      : called
        ? parentOf(answer)
        : text(field(answer, "uuid"));
  while (at !== undefined && type(at) !== "user" && type(at) !== "assistant")
    at = parentOf(byUuid.get(at));
  return at;
}
