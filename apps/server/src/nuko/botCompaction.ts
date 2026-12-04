import { nukoIsBot } from "@t3tools/contracts";
import type { MessageId, OrchestrationV2AppThread, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

// Claude Code reads text after `/compact` as instructions for its summary. The stored message
// stays `/compact`, so every client and query that matches it exactly keeps seeing a compaction;
// only the prompt Claude receives carries this text.
export const NUKO_BOT_COMPACTION_INSTRUCTIONS = `This chat belongs to a Bot that keeps its lasting knowledge in notes and memory. In the summary, keep, verbatim where short:
- Every question you asked Julio that he has not answered yet, with its Yes / No wording.
- Every open item of work: its thread id, the machine it runs on, and its state.
- Approvals waiting on Julio, and what each one is for.
- Every commitment you made to Julio, such as "I'll tell you when it finishes".
- What Julio last asked for, in his words.
- Exact identifiers still needed (PR numbers, commit SHAs, branch names, file paths, URLs).
- Uncertain claims or working hypotheses under "## Unverified / Working Hypotheses" as "UNVERIFIED: <claim> (basis: <basis>)" (never state them as fact).
Drop tool output and worker text that is already saved in notes or memory; keep only what you concluded from it.`;

/** Claude Code takes the instructions as one prompt; keep it well under a screen of text. */
export const NUKO_BOT_COMPACTION_MAX_BYTES = 1024;

export const NUKO_BOT_COMPACTION_PROMPT = `/compact ${NUKO_BOT_COMPACTION_INSTRUCTIONS}`;

/** Idle compaction's floor for a Bot's chat; other threads keep upstream's. */
const NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS = 100_000;

/**
 * The prompt text Claude receives: Nuko's instructions after `/compact` when the server started
 * the compaction on a Bot's thread, otherwise the turn's own text. The turn context keeps the
 * plain `/compact`, so the adapter's own compaction checks still match it.
 */
export const nukoClaudeCompactionText = (input: {
  readonly appThread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage">;
  readonly message: {
    readonly text: string;
    readonly attachments: ReadonlyArray<unknown>;
    readonly createdBy: string;
    readonly creationSource: string;
  };
}): string =>
  nukoIsBot(input.appThread, true) &&
  input.message.text === "/compact" &&
  input.message.attachments.length === 0 &&
  input.message.createdBy === "agent" &&
  input.message.creationSource === "server"
    ? NUKO_BOT_COMPACTION_PROMPT
    : input.message.text;

export const nukoIdleCompactionMinTokens = (
  thread: Pick<OrchestrationV2AppThread, "botConfig" | "lineage">,
  upstreamMinTokens: number,
): number => (nukoIsBot(thread, true) ? NUKO_BOT_IDLE_COMPACTION_MIN_TOKENS : upstreamMinTokens);

/**
 * Whether a run was a Bot's turn on a server wake. Its end keeps the idle-compaction deadline
 * already set; Julio's turns set a new one.
 */
export const nukoBotWakeRun = Effect.fn("Nuko.botWakeRun")(
  function* (
    projections: Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThread" | "getThreadRecords"
    >,
    threadId: ThreadId,
    run: { readonly id: RunId; readonly userMessageId: MessageId },
  ) {
    if (!nukoIsBot(yield* projections.getThread(threadId), true)) return false;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [run.id],
      messageRoles: ["user"],
    });
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    return message?.creationSource === "server" && message.notification !== undefined;
  },
  Effect.orElseSucceed(() => false),
);
