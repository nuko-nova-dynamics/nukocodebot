import {
  type EnvironmentId,
  MessageId,
  nukoIsBot,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
  ThreadContextRecord,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";

const isThreadRecord = Schema.is(ThreadContextRecord);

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
    });
  }
  return [...sends.values()];
}
