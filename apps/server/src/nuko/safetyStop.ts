import type {
  Options as ClaudeQueryOptions,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderAdapterTurnMessage } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  activeChain,
  blockIds,
  messageIdOf,
} from "../orchestration-v2/Adapters/claudePreparedCompaction.ts";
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

export const nukoStoppedPrompt = (message: SDKMessage): string | null | undefined =>
  message.type === "system" && message.subtype === "model_refusal_no_fallback"
    ? (message.refused_user_message_uuid ?? null)
    : undefined;

export const nukoClaudeRetriedStop = (message: SDKMessage): boolean =>
  message.type === "user" &&
  message.parent_tool_use_id === null &&
  Reflect.get(message, "refusal_retry") === true;

export interface NukoSafetyCut {
  readonly after: "tool" | "message";
  readonly at: string | undefined;
  readonly tools: ReadonlyArray<string>;
  readonly droppedMessage: boolean;
  readonly removedIds: ReadonlyArray<string>;
  readonly emptiedCompaction: string | undefined;
}

const toolLabel = (block: unknown): string => {
  const name = text(field(block, "name")) ?? "a tool";
  const path = text(field(field(block, "input"), "file_path"));
  return path !== undefined && path.length <= 200 ? `${name} ${path}` : name;
};

export function nukoSafetyCut(
  entries: ReadonlyArray<object> | undefined,
): NukoSafetyCut | undefined {
  const whole = entries === undefined ? undefined : activeChain(entries);
  if (entries === undefined || whole === undefined) return undefined;
  const boundary = whole.findLastIndex((entry) => field(entry, "subtype") === "compact_boundary");
  const preserved = field(field(whole[boundary], "compactMetadata"), "preservedMessages");
  const uuids = field(preserved, "uuids");
  const byUuid = new Map(entries.map((entry) => [field(entry, "uuid"), entry]));
  const compacted = whole.slice(boundary + 1);
  const anchor = compacted.findIndex(
    (entry) => field(entry, "uuid") === field(preserved, "anchorUuid"),
  );
  const chain = compacted.toSpliced(
    anchor + 1,
    0,
    ...(Array.isArray(uuids) ? uuids : []).flatMap((uuid) => byUuid.get(uuid) ?? []),
  );
  const refused = new Set(
    entries.flatMap((entry) => [
      field(entry, "refusedMessageId"),
      ...(field(field(entry, "message"), "stop_reason") === "refusal" ? [messageIdOf(entry)] : []),
    ]),
  );
  const accepted = chain.findLastIndex((entry) => {
    const id = messageIdOf(entry);
    return id === undefined
      ? field(entry, "isCompactSummary") === true
      : field(field(entry, "message"), "model") !== "<synthetic>" && !refused.has(id);
  });
  const answer = accepted < 0 ? undefined : messageIdOf(chain[accepted]!);
  const callsOf = (ids: ReadonlySet<string>) =>
    entries
      .filter((entry) => ids.has(messageIdOf(entry) ?? ""))
      .flatMap((entry) => field(field(entry, "message"), "content"))
      .filter((block) => field(block, "type") === "tool_use");
  const calls = callsOf(new Set(answer === undefined ? [] : [answer]));
  const called = calls.length > 0;
  const last = called ? chain.findIndex((entry) => messageIdOf(entry) === answer) - 1 : accepted;
  const removed = chain.slice(last + 1);
  const ran = new Set<unknown>(
    entries
      .filter(
        (entry) =>
          field(entry, "type") === "user" &&
          field(entry, "refusalRetry") !== true &&
          field(entry, "toolDenialBeforeRun") !== true,
      )
      .flatMap((entry) => blockIds(entry, "tool_result")),
  );
  const refusedHere = removed
    .flatMap((entry) => messageIdOf(entry) ?? [])
    .filter((id) => refused.has(id));
  const tools = [
    ...calls,
    ...callsOf(new Set(refusedHere)).filter((block) => ran.has(field(block, "id"))),
  ].map(toolLabel);
  const at = text(field(chain[last], "uuid"));
  return {
    after: called ? "tool" : "message",
    at,
    tools,
    removedIds: removed.flatMap((entry) =>
      [field(entry, "uuid"), field(field(entry, "attachment"), "source_uuid")].flatMap(
        (id) => text(id) ?? [],
      ),
    ),
    emptiedCompaction:
      at !== undefined &&
      at === field(preserved, "anchorUuid") &&
      Array.isArray(uuids) &&
      uuids.length > 0
        ? text(field(whole[boundary], "uuid"))
        : undefined,
    droppedMessage:
      called &&
      removed.some(
        (entry) =>
          field(field(entry, "attachment"), "commandMode") === "prompt" ||
          (field(entry, "type") === "user" &&
            field(entry, "isMeta") !== true &&
            field(entry, "interruptedByCancel") !== true &&
            blockIds(entry, "tool_result").length === 0),
      ),
  };
}

export function nukoWithoutKeptMessages(line: string, compaction: string): string {
  if (!line.includes(compaction) || !line.includes('"preservedMessages"')) return line;
  const entry: unknown = JSON.parse(line);
  const metadata = field(entry, "compactMetadata");
  if (field(entry, "uuid") !== compaction || typeof metadata !== "object" || metadata === null)
    return line;
  Reflect.deleteProperty(metadata, "preservedMessages");
  return JSON.stringify(entry);
}

export interface NukoSafetyEnd {
  readonly at: string | undefined;
  readonly leaves: "message" | "history" | undefined;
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
  left: NukoSafetyEnd & { readonly removed: RemovedSteps | undefined },
): Partial<Pick<OrchestrationV2ProviderThread, "nativeConversationHeadRef" | "nativeMetadata">> {
  const {
    nukoSafetyStop: stop,
    nukoRemovedSteps: steps,
    ...metadata
  } = thread.nativeMetadata ?? {};
  return {
    ...(left.at === undefined
      ? {}
      : {
          nativeConversationHeadRef: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId: left.at,
            strength: "weak" as const,
          },
        }),
    ...(left.leaves === stop && left.removed === steps
      ? {}
      : {
          nativeMetadata: {
            ...metadata,
            ...(left.leaves === undefined ? {} : { nukoSafetyStop: left.leaves }),
            ...(left.removed === undefined ? {} : { nukoRemovedSteps: left.removed }),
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
  stoppedPart: (model: string) => stoppedBy(model, "part of this turn"),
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
    `${stoppedBy(model, "this turn")} The earlier conversation was set aside, so your next message starts without it.`,
  endedUnopened: (model: string) =>
    `${stoppedBy(model, "this turn")} The thread could not carry on from there, so send your next message.`,
  cannotRun: (model: string) =>
    `${nukoModelName(model)} could not answer, and this thread does not switch models by itself. Send the message again later, or pick another model.`,
};

export function nukoContinueText(
  cut: Pick<NukoSafetyCut, "after" | "tools" | "droppedMessage">,
  background: boolean,
  endedBackgroundWork: boolean,
  earlier: RemovedSteps | undefined,
): string {
  const ended = endedBackgroundWork
    ? "Background commands and subagents you had running were stopped: start again what you still need."
    : "";
  const note = earlier === undefined ? "" : `\n\n${removedNote(earlier)}`;
  if (cut.after === "message" && !background) {
    return `Nuko: the model's safety filter stopped the last message, so it was removed from this conversation. The model did not change. Do not try to get, restate or work around what it held. If earlier work here is unfinished and does not depend on it, carry on with that.${ended === "" ? "" : ` ${ended}`} In your answer, say in one line that the message was stopped and left out.${note}`;
  }
  const step =
    cut.after === "tool"
      ? `your last step (${cut.tools.join(", ")}). It had already run, and it and its result were removed from this conversation`
      : "a background update, so that update was removed from this conversation";
  const text = [
    `Nuko: the model's safety filter stopped ${step}. The model did not change.`,
    "Do not repeat it, and do not try to get, restate or work around what it held.",
    "Do everything in the task that does not depend on it.",
    ...(cut.droppedMessage
      ? ["A message that arrived during that step was removed with it: ask for it again."]
      : []),
    ...(ended === "" ? [] : [ended]),
    "In your answer, say in one line what you left out.",
  ].join(" ");
  return `${text}${note}`;
}

const SET_ASIDE_NOTE =
  "Nuko: the model's safety filter kept stopping this thread, so the earlier conversation was set aside and you cannot see it. Answer the message above on its own, and ask if you need something from before.";

const removedNote = ({ tools, droppedMessage }: RemovedSteps) =>
  `Nuko: the model's safety filter stopped an earlier turn, so its last steps were removed from this conversation. These had already run: ${tools.join(", ")}. Do not repeat them. If you need to know whether one took effect, check that, without trying to read back what was stopped.${
    droppedMessage
      ? " A message sent during those steps was removed too; its sender was asked to send it again."
      : ""
  }`;

export const nukoCarriesNote = (message: string, removed: RemovedSteps | undefined): boolean =>
  removed !== undefined && message.includes(removedNote(removed));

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
