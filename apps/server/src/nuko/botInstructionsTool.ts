import { BOT_FILE_MAX_CHARS, OrchestratorMcpFailure, type ThreadId } from "@t3tools/contracts";
import { SEND_TO_USER_MAX_LENGTH } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { nukoIsJulioMessage } from "./botCreateTool.ts";
import {
  nukoListInstructionsVersions,
  nukoReadInstructionsVersion,
  nukoStorePreferences,
} from "./botInstructionsVersions.ts";

const Parameters = Schema.Struct({
  action: Schema.Literals(["rewrite", "versions", "restore"]),
  text: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_FILE_MAX_CHARS)).annotate({
      description: "rewrite: the whole new instructions, in Julio's terms.",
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
    "Your instructions (preferences.md). rewrite replaces them whole, so you can merge, reword and drop lines; the replaced text is kept as a version. versions lists the saved versions, newest first; restore puts one back.",
  parameters: Parameters,
  success: Schema.Struct({
    instructions: Schema.optional(Schema.String),
    versions: Schema.optional(Schema.Array(Version)),
    /** Shown to Julio in the chat as the Bot's message, like send_to_user. */
    sentMessage: Schema.optional(Schema.String),
    next: Schema.optional(Schema.String),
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

/**
 * The caller's active run and whether Julio typed every message that started it. The MCP scope
 * names no run, so this is read when the call starts, while its own run is the active one.
 */
const callerTurn = Effect.fn("Nuko.callerTurn")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const runId = shell?.activeRunId ?? null;
  if (runId === null) return { runId, byJulio: false };
  const { messages } = yield* threads
    .getThreadRecords(threadId, ["messages"], { messageRunIds: [runId], messageRoles: ["user"] })
    .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
  return { runId, byJulio: messages.length > 0 && messages.every(nukoIsJulioMessage) };
});

const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

/** Lines of `before` not in `after` and the reverse, in order, by longest common subsequence. */
const lineDiff = (before: ReadonlyArray<string>, after: ReadonlyArray<string>) => {
  const common = before.map(() => Array.from({ length: after.length + 1 }, () => 0));
  common.push(Array.from({ length: after.length + 1 }, () => 0));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      common[i]![j] =
        before[i] === after[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const removed: Array<string> = [];
  const added: Array<string> = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      i += 1;
      j += 1;
    } else if (
      j >= after.length ||
      (i < before.length && common[i + 1]![j]! >= common[i]![j + 1]!)
    ) {
      removed.push(before[i]!);
      i += 1;
    } else {
      added.push(after[j]!);
      j += 1;
    }
  }
  return { removed, added };
};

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
