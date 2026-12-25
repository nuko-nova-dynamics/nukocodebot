import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "../cli/config.ts";
// thread.ts registers this command, so its values are read only when the command runs.
import { printJson, reportThreadErrors, withThreadTools } from "../cli/thread.ts";

const PAGE = 100;
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const decodeToolText = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ output: Schema.optional(Schema.Struct({ sentMessage: Schema.String })) }),
  ),
);

const messageOf = (item: OrchestratorMcpThreadTimelineItem) =>
  item.text === null
    ? null
    : Option.getOrNull(
        Option.flatMap(decodeToolText(item.text), (tool) =>
          Option.fromNullishOr(tool.output?.sentMessage),
        ),
      );

/**
 * `t3 thread seen <thread>`: the Bot's latest `send_to_user` messages and, for each, every app
 * that had it on screen and when. `--item` asks about one message.
 */
export const nukoThreadSeenCommand = Command.make("seen", {
  ...projectLocationFlags,
  thread: Argument.String("thread").pipe(Argument.withDescription("The Bot's thread id.")),
  item: Flag.String("item").pipe(
    Flag.withDescription("The send_to_user tool item id to ask about."),
    Flag.optional,
  ),
  messages: Flag.Int("messages").pipe(
    Flag.withDescription("How many of the latest sent messages to list."),
    Flag.withDefault(10),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON instead of text."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Show where and when each message a Bot sent with send_to_user was on screen.",
  ),
  Command.withHandler((flags) =>
    reportThreadErrors(
      withThreadTools(
        flags,
        Effect.fn("cli.thread.seen")(function* (tools) {
          const threadId = yield* decodeThreadId(flags.thread.trim()).pipe(Effect.orDie);
          const found: Array<OrchestratorMcpThreadTimelineItem> = [];
          let before: number | undefined;
          do {
            const page = yield* tools.call(
              "t3_thread_read",
              {
                threadId,
                view: "activity",
                limit: PAGE,
                runLimit: 1,
                ...(Option.isSome(flags.item) ? { itemId: flags.item.value } : {}),
                ...(before === undefined ? {} : { beforePosition: before }),
              },
              OrchestratorMcpThreadReadResult,
            );
            found.unshift(
              ...page.items.filter(
                (item) =>
                  item.seen !== undefined &&
                  (Option.isNone(flags.item) || item.itemId === flags.item.value),
              ),
            );
            before = page.earlierPosition ?? undefined;
          } while (
            Option.isNone(flags.item) &&
            before !== undefined &&
            found.length < flags.messages
          );
          const messages = found.slice(-flags.messages).map((item) => ({
            itemId: item.itemId,
            sentAt: item.updatedAt,
            message: messageOf(item),
            seen: item.seen ?? [],
          }));
          if (flags.json) return yield* printJson(messages);
          if (messages.length === 0) {
            return yield* Console.log("No send_to_user messages found.");
          }
          for (const entry of messages) {
            const text = (entry.message ?? "").replace(/\s+/gu, " ");
            yield* Console.log(
              `\n${entry.sentAt}  ${entry.itemId}\n  ${text.length > 100 ? `${text.slice(0, 99)}…` : text}`,
            );
            if (entry.seen.length === 0) yield* Console.log("  not seen on any app");
            for (const seen of entry.seen) {
              yield* Console.log(
                `  seen ${seen.seenAt} on ${seen.client} ${seen.appVersion}${seen.session === null ? "" : ` (${seen.session})`}`,
              );
            }
          }
        }),
      ),
    ),
  ),
);
