import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { ClaudeAgentSdkQueryRunnerShape } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { makeClaudeControlResponseWrites } from "./claudeControlResponseWrites.ts";

type WriteCallback = (error?: Error | null) => void;

export const makeFakeClaudeStdin = () => {
  let holding = false;
  const held: Array<WriteCallback | undefined> = [];
  const heldWrite = Deferred.makeUnsafe<void>();
  const lines: Array<string> = [];
  const closeListeners: Array<() => void> = [];
  const stdin = {
    write: (
      chunk: unknown,
      encodingOrCallback?: BufferEncoding | WriteCallback,
      maybeCallback?: WriteCallback,
    ) => {
      const callback =
        typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback;
      lines.push(String(chunk));
      if (holding) {
        held.push(callback);
        Deferred.doneUnsafe(heldWrite, Exit.void);
      } else {
        void Promise.resolve().then(() => callback?.());
      }
      return true;
    },
    once: (event: string, listener: () => void) => {
      if (event === "close") closeListeners.push(listener);
      return stdin;
    },
  };
  const writes = makeClaudeControlResponseWrites();
  writes.watch({
    stdin: stdin as unknown as SpawnedProcess["stdin"],
    once: () => {},
  } as unknown as Pick<SpawnedProcess, "stdin" | "once">);

  const queryRunner = (runner: ClaudeAgentSdkQueryRunnerShape): ClaudeAgentSdkQueryRunnerShape => ({
    ...runner,
    open: (input) => {
      const canUseTool = input.options.canUseTool;
      return runner
        .open(
          canUseTool === undefined
            ? input
            : {
                ...input,
                options: {
                  ...input.options,
                  canUseTool: (toolName, toolInput, options) =>
                    canUseTool(toolName, toolInput, options).then((result) => {
                      if (result !== null) {
                        stdin.write(
                          `${JSON.stringify({
                            type: "control_response",
                            response: {
                              subtype: "success",
                              request_id: options.requestId,
                              response: { ...result, toolUseID: options.toolUseID },
                            },
                          })}\n`,
                        );
                      }
                      return result;
                    }),
                },
              },
        )
        .pipe(
          Effect.map((session) => ({ ...session, nukoControlResponseWritten: writes.written })),
        );
    },
  });

  return {
    queryRunner,
    hold: () => {
      holding = true;
    },
    awaitHeldWrite: Deferred.await(heldWrite),
    release: Effect.sync(() => {
      holding = false;
      for (const callback of held.splice(0)) callback?.();
    }),
    disconnect: Effect.sync(() => {
      for (const callback of held.splice(0)) callback?.(new Error("write EPIPE"));
      for (const listener of closeListeners) listener();
    }),
    controlResponses: () => lines.filter((line) => line.startsWith('{"type":"control_response"')),
  };
};
