import type { OrchestrationV2ConversationMessage, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { nukoClip } from "./botChat/clip.ts";
import { nukoIsJulioMessage } from "./julioMessage.ts";

const QUOTE_MAX_CHARS = 300;
const MAX_QUOTES = 3;

/**
 * The line a worker's end notice adds when Julio wrote to it in that turn, so its Bot sees a
 * repeated correction. A steer joins the run, so every message of his in it counts.
 */
export const nukoWorkerJulioLine = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) => {
  const quotes = messages
    .filter(nukoIsJulioMessage)
    .map((message) => message.text.replace(/\s+/g, " ").trim())
    .filter((text) => text !== "")
    .slice(-MAX_QUOTES)
    .map((text) => `"${nukoClip(text, QUOTE_MAX_CHARS)}"`);
  return quotes.length === 0 ? "" : `\n  Julio wrote to it in that turn: ${quotes.join(" then ")}`;
};

export const nukoWorkerJulioNote = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  runId: RunId,
) =>
  projections
    .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId], messageRoles: ["user"] })
    .pipe(
      Effect.map(({ messages }) => nukoWorkerJulioLine(messages)),
      Effect.orElseSucceed(() => ""),
    );
