import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadMoveToProjectResult } from "@t3tools/contracts/nuko/threadMove";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "../cli/config.ts";
// thread.ts registers this command, so its values are read only when the command runs.
import {
  printJson,
  reportThreadErrors,
  resolveProject,
  ThreadUsageError,
  withThreadTools,
} from "../cli/thread.ts";

const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);

/**
 * `t3 thread move <thread> --to <project>` moves one thread with its subagents and side chats;
 * `t3 thread move --from <project> --to <project>` moves every thread of a project.
 */
export const nukoThreadMoveCommand = Command.make("move", {
  ...projectLocationFlags,
  thread: Argument.String("thread").pipe(
    Argument.withDescription("The thread to move. Omit it with --from."),
    Argument.optional,
  ),
  to: Flag.String("to").pipe(
    Flag.withDescription("Project id or a path inside the project the threads move to."),
  ),
  from: Flag.String("from").pipe(
    Flag.withDescription("Move every thread of this project (id or path) instead of one thread."),
    Flag.optional,
  ),
  archive: Flag.Boolean("archive").pipe(
    Flag.withDescription("Also archive every moved thread."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON instead of text."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Move threads to another project on the same server. Folders, branches and history stay.",
  ),
  Command.withHandler((flags) =>
    reportThreadErrors(
      Effect.gen(function* () {
        if (Option.isSome(flags.thread) === Option.isSome(flags.from)) {
          return yield* new ThreadUsageError({
            detail: "Name one thread, or pass --from with a project, not both.",
          });
        }
        const threadId = Option.isSome(flags.thread)
          ? yield* decodeThreadId(flags.thread.value.trim()).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadUsageError({ detail: `'${flags.thread}' is not a thread id.`, cause }),
              ),
            )
          : undefined;
        yield* withThreadTools(
          flags,
          Effect.fn("cli.thread.move")(function* (tools) {
            const target = yield* resolveProject(tools, flags.to);
            const source = Option.isSome(flags.from)
              ? yield* resolveProject(tools, flags.from.value)
              : undefined;
            const result = yield* tools.call(
              "t3_thread_move",
              {
                projectId: target.id,
                ...(threadId === undefined ? {} : { threadId }),
                ...(source === undefined ? {} : { fromProjectId: source.id }),
                ...(flags.archive ? { archive: true } : {}),
              },
              ThreadMoveToProjectResult,
            );
            if (flags.json) return yield* printJson(result);
            yield* Console.log(
              `Moved ${result.moved} ${result.moved === 1 ? "thread" : "threads"} to ${target.title} (${target.id})${flags.archive ? `; archived ${result.archived}` : ""}.`,
            );
            for (const failure of result.failed) {
              yield* Console.log(
                `Not done: ${failure.threadId}  ${failure.title}: ${failure.reason}`,
              );
            }
            if (source !== undefined && result.leftInSource !== undefined) {
              yield* Console.log(
                result.leftInSource === 0
                  ? `${source.title} (${source.id}) has no threads left. Remove it with: t3 project remove ${source.id}`
                  : `${source.title} (${source.id}) still has ${result.leftInSource} ${result.leftInSource === 1 ? "thread" : "threads"}.`,
              );
            }
          }),
        );
      }),
    ),
  ),
);
