import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

export class ClaudeControlResponseWriteError extends Schema.TaggedError<ClaudeControlResponseWriteError>()(
  "ClaudeControlResponseWriteError",
  {
    requestId: Schema.String,
    reason: Schema.Literals(["write-failed", "process-closed", "timeout", "error-response"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude's answer to control request ${this.requestId} was not written (${this.reason}).`;
  }
}

const CONTROL_RESPONSE_PREFIX = '{"type":"control_response"';

interface ControlResponse {
  readonly requestId: string;
  readonly succeeded: boolean;
}

const controlResponse = (chunk: unknown): ControlResponse | undefined => {
  if (typeof chunk !== "string" || !chunk.startsWith(CONTROL_RESPONSE_PREFIX)) return undefined;
  try {
    const parsed: unknown = JSON.parse(chunk);
    const response =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "response") : undefined;
    if (typeof response !== "object" || response === null) return undefined;
    const requestId = Reflect.get(response, "request_id");
    return typeof requestId === "string"
      ? { requestId, succeeded: Reflect.get(response, "subtype") === "success" }
      : undefined;
  } catch {
    return undefined;
  }
};

type WriteCallback = (error?: Error | null) => void;

export interface ClaudeControlResponseWrites {
  readonly watch: (process: Pick<SpawnedProcess, "stdin" | "once">) => void;
  readonly written: (requestId: string) => Effect.Effect<void, ClaudeControlResponseWriteError>;
}

export const makeClaudeControlResponseWrites = (
  timeout: Duration.Input = Duration.seconds(5),
): ClaudeControlResponseWrites => {
  const waiting = new Map<string, Deferred.Deferred<void, ClaudeControlResponseWriteError>>();
  let closed = false;
  const settle = (requestId: string, exit: Exit.Exit<void, ClaudeControlResponseWriteError>) => {
    const written = waiting.get(requestId);
    if (written === undefined) return;
    waiting.delete(requestId);
    Deferred.doneUnsafe(written, exit);
  };
  const close = () => {
    closed = true;
    for (const requestId of waiting.keys()) {
      settle(
        requestId,
        Exit.fail(new ClaudeControlResponseWriteError({ requestId, reason: "process-closed" })),
      );
    }
  };
  return {
    watch: (process) => {
      closed = false;
      const stdin = process.stdin;
      const write = stdin.write.bind(stdin) as (
        chunk: unknown,
        encoding?: BufferEncoding,
        callback?: WriteCallback,
      ) => boolean;
      stdin.write = ((
        chunk: unknown,
        encodingOrCallback?: BufferEncoding | WriteCallback,
        maybeCallback?: WriteCallback,
      ) => {
        const callback =
          typeof encodingOrCallback === "function" ? encodingOrCallback : maybeCallback;
        const encoding = typeof encodingOrCallback === "function" ? undefined : encodingOrCallback;
        const response = controlResponse(chunk);
        if (response === undefined) return write(chunk, encoding, callback);
        const { requestId } = response;
        if (!response.succeeded) {
          settle(
            requestId,
            Exit.fail(new ClaudeControlResponseWriteError({ requestId, reason: "error-response" })),
          );
          return write(chunk, encoding, callback);
        }
        return write(chunk, encoding, (error) => {
          settle(
            requestId,
            error
              ? Exit.fail(
                  new ClaudeControlResponseWriteError({
                    requestId,
                    reason: "write-failed",
                    cause: error,
                  }),
                )
              : Exit.void,
          );
          callback?.(error);
        });
      }) as SpawnedProcess["stdin"]["write"];
      stdin.once("close", close);
      process.once("exit", close);
    },
    written: (requestId) => {
      if (closed) {
        return Effect.fail(
          new ClaudeControlResponseWriteError({ requestId, reason: "process-closed" }),
        );
      }
      const written = Deferred.makeUnsafe<void, ClaudeControlResponseWriteError>();
      waiting.set(requestId, written);
      return Deferred.await(written).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.sync(() => waiting.delete(requestId)).pipe(
              Effect.andThen(
                Effect.fail(new ClaudeControlResponseWriteError({ requestId, reason: "timeout" })),
              ),
            ),
        }),
      );
    },
  };
};
