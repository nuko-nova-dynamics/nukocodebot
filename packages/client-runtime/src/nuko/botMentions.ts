import { type EnvironmentId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationMessageContext,
  ThreadContextRecord,
  EnvironmentContextRecord,
} from "@t3tools/contracts/composerContext";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";

const isThreadRecord = Schema.is(ThreadContextRecord);

// The chips that name threads and machines carry over, so the Bot's copy shows them as sent.
// Other records point at files and attachments of the original send.
const isEnvironmentRecord = Schema.is(EnvironmentContextRecord);
const carriedRecords = (records: ReadonlyArray<unknown>) => [
  ...new Map(
    records.flatMap((record) =>
      isThreadRecord(record) || isEnvironmentRecord(record)
        ? [[record.contextId, record] as const]
        : [],
    ),
  ).values(),
];

interface MentionShell {
  readonly id: ThreadId;
  readonly title: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly archivedAt: unknown;
  readonly deletedAt?: unknown;
  readonly botConfig?: object | null | undefined;
  readonly lineage: { readonly parentThreadId: string | null };
}

export interface NukoBotMentionSend {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly context?: OrchestrationMessageContext;
}

/**
 * Copies of a sent message for each Bot it mentions, sent by the person's own client as their own
 * messages, with a link back; ids come from the original, so a retry sends each once. In a Bot's
 * own chat a mention only names another Bot, unless the message opens with it.
 */
export function nukoBotMentionSends(input: {
  /** The sent message's context records; a mention is a thread record. */
  readonly records: ReadonlyArray<unknown> | undefined;
  readonly shellOf: (environmentId: EnvironmentId, threadId: ThreadId) => MentionShell | null;
  readonly from: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    /** The message was written in a Bot's own chat. */
    readonly isBot?: boolean;
  };
  readonly messageId: string;
  readonly text: string;
}): ReadonlyArray<NukoBotMentionSend> {
  const sends = new Map<string, NukoBotMentionSend>();
  // The chips the message opens with, before any words: a reply card or several mentions.
  const opening = new Set<string>();
  let openingEnd = 0;
  for (const reference of collectComposerContextReferences(input.text)) {
    if (input.text.slice(openingEnd, reference.start).trim() !== "") break;
    opening.add(reference.contextId);
    openingEnd = reference.end;
  }
  const carried = carriedRecords(input.records ?? []);
  const context: OrchestrationMessageContext | undefined =
    carried.length === 0 ? undefined : { version: 1, records: carried };
  for (const record of input.records ?? []) {
    if (!isThreadRecord(record)) continue;
    if (input.from.isBot === true && !opening.has(record.contextId)) continue;
    if (
      record.environmentId === input.from.environmentId &&
      record.threadId === input.from.threadId
    )
      continue;
    const shell = input.shellOf(record.environmentId, record.threadId);
    if (shell === null || shell.archivedAt != null || shell.deletedAt != null) continue;
    if (!nukoIsBot(shell)) continue;
    const key = `${record.environmentId}/${record.threadId}`;
    if (sends.has(key)) continue;
    const link = formatThreadLink(
      { environmentId: input.from.environmentId, threadId: input.from.threadId },
      input.from.title,
    );
    sends.set(key, {
      environmentId: record.environmentId,
      threadId: record.threadId,
      messageId: MessageId.make(`${input.messageId}:mention:${record.threadId}`),
      // oxlint-disable-next-line t3code/no-untranslated-copy -- The Bot reads it; agent text stays English.
      text: `Mentioned you in ${link}:\n\n${input.text}`,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      ...(context === undefined ? {} : { context }),
    });
  }
  return [...sends.values()];
}
