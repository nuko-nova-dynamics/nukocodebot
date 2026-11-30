import type { OrchestrationV2AppThread } from "@t3tools/contracts";

// Claude Code reads text after `/compact` as instructions for its summary. The stored message
// stays `/compact`, so every client and query that matches it exactly keeps seeing a compaction;
// only the prompt Claude receives carries this text.
export const NUKO_BOT_COMPACTION_INSTRUCTIONS = `This chat belongs to a Bot that keeps its lasting knowledge in notes and memory. In the summary, keep, verbatim where short:
- Every question you asked Julio that he has not answered yet, with its Yes / No wording.
- Every open item of work: its thread id, the machine it runs on, and its state.
- Approvals waiting on Julio, and what each one is for.
- Every commitment you made to Julio, such as "I'll tell you when it finishes".
- What Julio last asked for, in his words.
Drop tool output and worker text that is already saved in notes or memory; keep only what you concluded from it.`;

/** Claude Code takes the instructions as one prompt; keep it well under a screen of text. */
export const NUKO_BOT_COMPACTION_MAX_BYTES = 1024;

export const NUKO_BOT_COMPACTION_PROMPT = `/compact ${NUKO_BOT_COMPACTION_INSTRUCTIONS}`;

/** Idle compaction's floor for a Bot's chat; other threads keep upstream's. */
const NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS = 100_000;

const isBotThread = (thread: Pick<OrchestrationV2AppThread, "botConfig">): boolean =>
  thread.botConfig != null;

/**
 * The prompt text Claude receives: Nuko's instructions after `/compact` when the server started
 * the compaction on a Bot's thread, otherwise the turn's own text. The turn context keeps the
 * plain `/compact`, so the adapter's own compaction checks still match it.
 */
export const nukoClaudeCompactionText = (input: {
  readonly appThread: Pick<OrchestrationV2AppThread, "botConfig">;
  readonly message: {
    readonly text: string;
    readonly attachments: ReadonlyArray<unknown>;
    readonly createdBy: string;
    readonly creationSource: string;
  };
}): string =>
  isBotThread(input.appThread) &&
  input.message.text === "/compact" &&
  input.message.attachments.length === 0 &&
  input.message.createdBy === "agent" &&
  input.message.creationSource === "server"
    ? NUKO_BOT_COMPACTION_PROMPT
    : input.message.text;

export const nukoIdleCompactionMinTokens = (
  thread: Pick<OrchestrationV2AppThread, "botConfig">,
  upstreamMinTokens: number,
): number => (isBotThread(thread) ? NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS : upstreamMinTokens);
