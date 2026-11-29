import {
  BOT_FILE_MAX_CHARS,
  NukoChatOutputFields,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { SEND_TO_USER_MAX_LENGTH } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { NukoBotChat } from "./botChat/BotChatService.ts";
import { nukoClip } from "./botChat/clip.ts";
import { nukoCallerTurn as callerTurn } from "./callerTurn.ts";
import { lineDiff, lines } from "./lineDiff.ts";
import {
  nukoListInstructionsVersions,
  nukoReadInstructionsVersion,
  nukoStorePreferences,
} from "./botInstructionsVersions.ts";

const Parameters = Schema.Struct({
  action: Schema.Literals(["rewrite", "propose", "versions", "restore"]),
  text: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_FILE_MAX_CHARS)).annotate({
      description: "rewrite, propose: the whole new instructions, in Julio's terms.",
    }),
  ),
  reason: Schema.optional(
    Schema.String.check(Schema.isMaxLength(300)).annotate({
      description: "propose: one line on why, for Julio.",
    }),
  ),
  version: Schema.optional(
    Schema.String.annotate({ description: "restore: a version from action versions." }),
  ),
});

const Version = Schema.Struct({
  version: Schema.String,
  savedAt: Schema.String,
  chars: Schema.Number,
  firstLine: Schema.String,
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotInstructions = Tool.make("t3_bot_instructions", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
  ],
  description:
    "Your instructions (preferences.md). rewrite replaces them whole, so you can merge, reword and drop lines; the replaced text is kept as a version. propose shows Julio the change as a card with Update and Not now and changes nothing until he picks Update. versions lists the saved versions, newest first; restore puts one back.",
  parameters: Parameters,
  success: Schema.Struct({
    instructions: Schema.optional(Schema.String),
    versions: Schema.optional(Schema.Array(Version)),
    /** Shown to Julio in the chat as the Bot's message, like send_to_user. */
    sentMessage: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
    ...NukoChatOutputFields,
  }),
})
  .annotate(Tool.Title, "Change your instructions")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** A titled list of lines within `budget` characters, ending with how many did not fit. */
const section = (title: string, mark: string, entries: ReadonlyArray<string>, budget: number) => {
  if (entries.length === 0) return "";
  let text = `${title}\n`;
  for (const [index, entry] of entries.entries()) {
    const line = `\n${mark} ${entry}`;
    // Leaves room for the "… and N more" line.
    if (text.length + line.length > budget - 20) {
      return `${text}\n\n… and ${entries.length - index} more`;
    }
    text += line;
  }
  return text;
};

/**
 * What a turn Julio did not start changed, as the Bot's message to him: such a turn may come from
 * a worker's or a web page's text, so he always sees the change and how to undo it.
 */
export const nukoInstructionsChangeNotice = (before: string, after: string): string => {
  const { removed, added } = lineDiff(lines(before), lines(after));
  const head =
    "I changed my instructions in a turn you did not start (a watch update, routine or another thread). Say undo and I put the earlier version back.";
  const room = SEND_TO_USER_MAX_LENGTH - head.length - 6;
  const removedText = section("Removed:", "-", removed, room / 2);
  const addedText = section("Added:", "+", added, room - removedText.length);
  const removedFull = section("Removed:", "-", removed, room - addedText.length);
  // Blank lines keep Markdown from folding the next heading into the last list item.
  const body = [removedFull, addedText].filter((part) => part !== "").join("\n\n");
  return body === "" ? `${head}\n\nOnly blank lines or spacing changed.` : `${head}\n\n${body}`;
};

/** The tool's work, without the MCP caller checks; tests call it directly. */
export const nukoBotInstructionsAction = Effect.fn("Nuko.botInstructions")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Only a Bot has instructions.",
    });
  }
  const files = {
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
  };
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const preferencesPath = files.path.join(
    files.path.resolve(baseDir, "bots"),
    BotService.memoryFolderName(callerId),
    "preferences.md",
  );
  const unreadable = () => failure("Your instructions could not be read.");
  const turn = yield* callerTurn(threads, callerId);

  if (input.action === "versions") {
    const versions = yield* nukoListInstructionsVersions(files, preferencesPath).pipe(
      Effect.mapError(unreadable),
    );
    return { versions };
  }

  if (input.action === "propose") {
    if (input.text === undefined || input.text.trim() === "") {
      return yield* failure("propose needs the whole new instructions as text.");
    }
    const chat = yield* Effect.serviceOption(NukoBotChat);
    if (Option.isNone(chat)) return yield* failure("This server cannot show proposals.");
    const proposed = input.text.endsWith("\n") ? input.text : `${input.text}\n`;
    const current = yield* files.fileSystem.readFileString(preferencesPath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
      }),
      Effect.mapError(unreadable),
    );
    if (current === proposed) return { instructions: current, next: "Nothing to propose." };
    const reason = nukoClip(input.reason ?? "", 300);
    const proposalId = yield* chat.value
      .propose({ botThreadId: callerId, base: current, proposed, reason })
      .pipe(Effect.mapError((error) => failure(error.message)));
    return {
      nukoChat: { kind: "instructions" as const, proposalId, reason },
      next: "Julio sees the change with Update and Not now in your chat. Do not apply it yourself; your instructions stay as they are until he picks Update.",
    };
  }

  let next: string;
  if (input.action === "rewrite") {
    if (input.text === undefined || input.text.trim() === "") {
      return yield* failure("rewrite needs the whole new instructions as text.");
    }
    next = input.text.endsWith("\n") ? input.text : `${input.text}\n`;
  } else {
    if (input.version === undefined) {
      return yield* failure("restore needs a version from action versions.");
    }
    const saved = yield* nukoReadInstructionsVersion(files, preferencesPath, input.version).pipe(
      Effect.mapError(unreadable),
    );
    if (saved === null) {
      return yield* failure(`No version ${input.version}. List them with action versions.`);
    }
    next = saved;
  }

  const before =
    (yield* nukoStorePreferences(files, preferencesPath, next).pipe(Effect.mapError(unreadable))) ??
    "";
  if (before === next) return { instructions: next, next: "Nothing changed." };
  const stillSameRun = (yield* callerTurn(threads, callerId)).runId === turn.runId;
  if (turn.byJulio && stillSameRun) {
    return { instructions: next, next: "Tell Julio in one line what you changed." };
  }
  return {
    instructions: next,
    sentMessage: nukoInstructionsChangeNotice(before, next),
    next: "Julio was shown this change in your chat. Do not send it again.",
  };
});

export const nukoBotInstructionsHandler = McpToolAccess.actsAsCaller(nukoBotInstructionsAction);
