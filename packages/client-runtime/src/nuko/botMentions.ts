import {
  type EnvironmentId,
  MessageId,
  nukoIsBot,
  type OrchestrationMessageContext,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
  ThreadContextRecord,
  EnvironmentContextRecord,
} from "@t3tools/contracts";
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
 * The messages a sent message makes for the Bots it mentions: each mentioned Bot, other than the
 * thread it was written in, gets the same words with a link back. The person's own client sends
 * them, as their own messages, so each Bot reads them as the person's request about that thread.
 * The id comes from the original message, so a retry sends each one once.
 */
export function nukoBotMentionSends(input: {
  /** The sent message's context records; a mention is a thread record. */
  readonly records: ReadonlyArray<unknown> | undefined;
  readonly shellOf: (environmentId: EnvironmentId, threadId: ThreadId) => MentionShell | null;
  readonly from: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  };
  readonly messageId: string;
  readonly text: string;
}): ReadonlyArray<NukoBotMentionSend> {
  const sends = new Map<string, NukoBotMentionSend>();
  const carried = carriedRecords(input.records ?? []);
  const context: OrchestrationMessageContext | undefined =
    carried.length === 0 ? undefined : { version: 1, records: carried };
  for (const record of input.records ?? []) {
    if (!isThreadRecord(record)) continue;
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
