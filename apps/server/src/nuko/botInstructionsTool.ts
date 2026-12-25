import { BOT_FILE_MAX_CHARS } from "@t3tools/contracts/bots";
import { NukoChatOutputFields } from "@t3tools/contracts/nuko/botChat";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { SEND_TO_USER_MAX_LENGTH } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { NukoBotChat, nukoSettleInstructionCards } from "./botChat/BotChatService.ts";
import { nukoClip } from "./botChat/clip.ts";
import { nukoSharedRules } from "./botChat/ruleCopies.ts";
import { nukoCallerTurn as callerTurn } from "./callerTurn.ts";
import { activeConstitutionStore } from "./constitution/store.ts";
import { lineDiff, lines } from "./lineDiff.ts";
import {
  nukoListInstructionsVersions,
  nukoReadInstructionsVersion,
  nukoStorePreferences,
  nukoStorePreferencesIf,
} from "./botInstructionsVersions.ts";
import {
  nukoApplyInstructionsEdits,
  nukoInstructionsRemoval,
  nukoRemovesMost,
} from "./instructionsChange.ts";
import { nukoGuardDreamPreferencesChange, nukoRecordDreamWakeApplication } from "./memory/dream.ts";
import { renderOwnerText } from "./owner.ts";

const Edit = Schema.Struct({
  oldText: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BOT_FILE_MAX_CHARS),
  ).annotate({
    description: "Copied exactly from your current instructions; it must appear in them once.",
  }),
  newText: Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS)).annotate({
    description: "What replaces it. Empty deletes it.",
  }),
});

const Parameters = Schema.Struct({
  action: Schema.Literals(["rewrite", "propose", "versions", "restore"]),
  edits: Schema.optional(
    Schema.Array(Edit).check(Schema.isMinLength(1), Schema.isMaxLength(20)).annotate({
      description:
        "rewrite, propose: changes to some lines of your current instructions, applied in order. Everything else stays as it is.",
    }),
  ),
  text: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_FILE_MAX_CHARS)).annotate({
      description:
        "rewrite, propose: the whole new instructions as short rules, every line you keep included. To change some lines, send edits instead.",
    }),
  ),
  replaceAll: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "rewrite, propose: true only when you mean to drop more than half of your instructions' lines.",
    }),
  ),
  reason: Schema.optional(
    Schema.String.check(Schema.isMaxLength(300)).annotate({
      description: "propose: one line on why, for {{owner}}.",
    }),
  ),
  corrections: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)))
      .check(Schema.isMinLength(2), Schema.isMaxLength(3))
      .annotate({
        description:
          "propose: when {{owner}} corrected you on the same point more than once, {{their}} words each time, quoted exactly, oldest first. The card shows them.",
      }),
  ),
  forAllBots: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "propose: true when every Bot should follow the rule. Update then also saves the lines it adds to shared memory.",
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

const Success = Schema.Struct({
  instructions: Schema.optional(Schema.String),
  versions: Schema.optional(Schema.Array(Version)),
  /** Shown to the owner in the chat as the Bot's message, like send_to_user. */
  sentMessage: Schema.optional(Schema.String),
  next: Schema.optional(Schema.String),
  ...NukoChatOutputFields,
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
    "Your instructions (preferences.md). Each line is one short, exact rule; {{owner's}} quotes and the date go in your note `rule-sources`. rewrite saves a change now and keeps the replaced text as a version. propose shows {{owner}} the change as a card with Update and Not now and changes nothing until {{they}} {{verb:picks|pick}} Update. Both take edits or text. To change some lines, send edits: each oldText copied exactly from your instructions, with its newText. text replaces them whole, so send it only to merge or reword most of them, with every line you keep; a change that drops more than half the lines also needs replaceAll. When {{owner}} corrected you on the same point more than once, propose the lasting rule with {{their}} words in corrections. versions lists the saved versions, newest first; restore puts one back.",
  parameters: Parameters,
  success: Success,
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
 * What a turn the owner did not start changed, as the Bot's message to him: such a turn may come from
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
  /** What the owner is told about a saved change: by the Bot in his own turn, else by a notice. */
  const saved = (before: string, next: string) =>
    callerTurn(threads, callerId).pipe(
      Effect.map((now): typeof Success.Type =>
        turn.byOwner && now.runId === turn.runId
          ? {
              instructions: next,
              next: renderOwnerText("Tell {{owner}} in one line what you changed."),
            }
          : {
              instructions: next,
              sentMessage: nukoInstructionsChangeNotice(before, next),
              next: renderOwnerText(
                "{{Owner}} was shown this change in your chat. Do not send it again.",
              ),
            },
      ),
    );

  if (input.action === "versions") {
    const versions = yield* nukoListInstructionsVersions(files, preferencesPath).pipe(
      Effect.mapError(unreadable),
    );
    return { versions };
  }

  const chat = yield* Effect.serviceOption(NukoBotChat);

  if (
    input.action !== "propose" &&
    (input.corrections !== undefined || input.forAllBots === true)
  ) {
    return yield* failure("corrections and forAllBots go only with action propose.");
  }

  if (input.action === "rewrite" || input.action === "propose") {
    if (input.action === "propose" && Option.isNone(chat)) {
      return yield* failure("This server cannot show proposals.");
    }
    const current = yield* files.fileSystem.readFileString(preferencesPath).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
      }),
      Effect.mapError(unreadable),
    );
    // A rule from repeated corrections changes only the lines it needs; empty instructions take text.
    if (input.corrections !== undefined && input.edits === undefined && current.trim() !== "") {
      return yield* failure(
        "A rule from repeated corrections goes in as edits: add or change only the lines it needs.",
      );
    }
    const change = changedText(input, current);
    if ("error" in change) return yield* failure(change.error);
    const next = change.text;
    yield* nukoGuardDreamPreferencesChange(callerId, current, next, input.forAllBots === true);
    if (next === current) {
      return {
        instructions: current,
        next: input.action === "propose" ? "Nothing to propose." : "Nothing changed.",
      };
    }
    const removal = nukoInstructionsRemoval(current, next);
    if (nukoRemovesMost(removal) && input.replaceAll !== true) {
      return yield* failure(
        `This would remove ${removal.lines} of the ${removal.of} lines in your instructions. To change some lines, send edits with oldText and newText instead of text. Only if you mean to drop that much, call again with replaceAll: true.`,
      );
    }
    if (input.action === "propose" && Option.isSome(chat)) {
      const forAllBots = input.forAllBots === true;
      const diff = lineDiff(lines(current), lines(next));
      const retiresActiveShared = activeConstitutionStore().retiresAttestedSharedRule(diff.removed);
      if (forAllBots && nukoSharedRules(diff.added).length === 0 && !retiresActiveShared) {
        return yield* failure(
          "forAllBots shares the lines your change adds or retires an attested shared rule, and this change does neither.",
        );
      }
      const reason = nukoClip(input.reason ?? "", 300);
      const proposalId = yield* chat.value
        .propose({ botThreadId: callerId, base: current, proposed: next, reason, forAllBots })
        .pipe(Effect.mapError((error) => failure(error.message)));
      return {
        nukoChat: {
          kind: "instructions" as const,
          proposalId,
          reason,
          ...(input.corrections === undefined
            ? {}
            : { corrections: input.corrections.map((quote) => nukoClip(quote, 300)) }),
          ...(forAllBots ? { forAllBots: true } : {}),
        },
        next: renderOwnerText(
          "{{Owner}} sees the change with Update and Not now in your chat. Do not apply it yourself; your instructions stay as they are until {{they}} {{verb:picks|pick}} Update.",
        ),
      };
    }
    // Freeze pre-edit preferences before a Bot tool rewrites preferences.md so unapproved edits
    // never elevate into owner-attested authority without an explicit Update approval.
    yield* activeConstitutionStore()
      .freezeAttestedPreferencesIfUnset(callerId, current)
      .pipe(Effect.mapError(unreadable));
    const written = yield* nukoStorePreferencesIf(files, preferencesPath, current, next).pipe(
      Effect.mapError(unreadable),
    );
    if (!written) {
      return yield* failure(
        "Your instructions changed while you were changing them. Read them again with t3_bot_memory_read and retry.",
      );
    }
    yield* nukoSettleInstructionCards(callerId);
    yield* nukoRecordDreamWakeApplication(callerId);
    return yield* saved(current, next);
  }

  if (input.version === undefined) {
    return yield* failure("restore needs a version from action versions.");
  }
  const restored = yield* nukoReadInstructionsVersion(files, preferencesPath, input.version).pipe(
    Effect.mapError(unreadable),
  );
  if (restored === null) {
    return yield* failure(`No version ${input.version}. List them with action versions.`);
  }
  const currentForRestore = yield* files.fileSystem.readFileString(preferencesPath).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
    }),
    Effect.mapError(unreadable),
  );
  yield* nukoGuardDreamPreferencesChange(callerId, currentForRestore, restored, false);
  yield* activeConstitutionStore()
    .freezeAttestedPreferencesIfUnset(callerId, currentForRestore)
    .pipe(Effect.mapError(unreadable));
  const before =
    (yield* nukoStorePreferences(files, preferencesPath, restored).pipe(
      Effect.mapError(unreadable),
    )) ?? "";
  if (before === restored) return { instructions: restored, next: "Nothing changed." };
  yield* nukoSettleInstructionCards(callerId);
  return yield* saved(before, restored);
});

/** The instructions a rewrite or proposal asks for: `edits` applied to `current`, or `text`. */
const changedText = (
  input: typeof Parameters.Type,
  current: string,
): { readonly text: string } | { readonly error: string } => {
  if (input.edits !== undefined && input.text !== undefined) {
    return { error: "Send edits or text, not both." };
  }
  let next: string;
  if (input.edits !== undefined) {
    const edited = nukoApplyInstructionsEdits(current, input.edits);
    if ("error" in edited) return edited;
    next = edited.text;
  } else if (input.text !== undefined) {
    next = input.text;
  } else {
    return {
      error: `${input.action} needs edits (to change some lines) or text (the whole new instructions).`,
    };
  }
  if (next.trim() === "") return { error: "That would leave your instructions blank." };
  const text = next.endsWith("\n") ? next : `${next}\n`;
  if (text.length > BOT_FILE_MAX_CHARS) {
    return {
      error: `That would make your instructions longer than ${BOT_FILE_MAX_CHARS} characters.`,
    };
  }
  return { text };
};

export const nukoBotInstructionsHandler = McpToolAccess.actsAsCaller(nukoBotInstructionsAction);
