import { BOT_FILE_MAX_CHARS } from "@t3tools/contracts/bots";
import { NukoChatOutputFields } from "@t3tools/contracts/nuko/botChat";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { NukoBotChat } from "../botChat/BotChatService.ts";
import { nukoClip } from "../botChat/clip.ts";
import {
  nukoApplyInstructionsEdits,
  nukoInstructionsRemoval,
  nukoRemovesMost,
} from "../instructionsChange.ts";
import { lineDiff, lines } from "../lineDiff.ts";
import { ownerWords, renderOwnerText } from "../owner.ts";
import { nukoReadVoice } from "./store.ts";

const Edit = Schema.Struct({
  oldText: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(BOT_FILE_MAX_CHARS)),
  newText: Schema.String.check(Schema.isMaxLength(BOT_FILE_MAX_CHARS)),
});

const Parameters = Schema.Struct({
  edits: Schema.Array(Edit).check(Schema.isMinLength(1), Schema.isMaxLength(20)).annotate({
    description:
      "Changes to the voice profile (t3_bot_memory_read shows it as voice): each oldText copied exactly from it, with its newText.",
  }),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).annotate({
    description:
      'One line for {{owner}}: what {{their}} edits to drafts showed, such as "You cut every sign-off."',
  }),
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotVoice = Tool.make("t3_bot_voice", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
  description:
    "Propose a change to {{owner's}} voice profile, the one every Bot follows when it drafts something {{they}} {{verb:sends|send}} as {{their}} own. {{Owner}} sees it as a card with Update and Not now; nothing changes until {{they}} {{verb:picks|pick}} Update. Keep the profile to style: plain rules, and at most a few short examples in {{their}} words with names and details taken out. Never copy mail into it.",
  parameters: Parameters,
  success: Schema.Struct({ next: Schema.String, ...NukoChatOutputFields }),
})
  .annotate(Tool.Title, "Propose a change to {{owner's}} voice")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const MAX_ADDED_LINES = 6;
const MAX_LINE_CHARS = 200;
const MAX_EXAMPLE_CHARS = 120;

/**
 * The profile every Bot reads holds style, not mail: short rules and short examples with nothing
 * that identifies anyone. Returns why an addition breaks that, or null.
 */
export const nukoVoiceEditProblem = (added: ReadonlyArray<string>): string | null => {
  if (added.length > MAX_ADDED_LINES) {
    return `Add at most ${MAX_ADDED_LINES} lines at a time; the profile is a few rules, not mail.`;
  }
  for (const line of added) {
    if (line.length > MAX_LINE_CHARS) {
      return `Keep each line under ${MAX_LINE_CHARS} characters: a rule, or a short example.`;
    }
    if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(line) || /https?:\/\/|www\./i.test(line)) {
      return "Take out email addresses and links: the profile holds style, never details from mail.";
    }
    if (/(?:\d[\s().-]?){7,}/.test(line)) {
      return "Take out phone numbers and long numbers: the profile holds style, never details from mail.";
    }
    for (const quote of line.match(/"[^"]*"|“[^”]*”/g) ?? []) {
      if (quote.length > MAX_EXAMPLE_CHARS) {
        return `Keep examples under ${MAX_EXAMPLE_CHARS} characters, in ${ownerWords().their} words with names and details taken out.`;
      }
    }
  }
  return null;
};

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const nukoBotVoiceAction = Effect.fn("Nuko.botVoice")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: renderOwnerText("Only a Bot proposes changes to {{owner's}} voice."),
    });
  }
  const chat = yield* Effect.serviceOption(NukoBotChat);
  if (Option.isNone(chat)) return yield* failure("This server cannot show proposals.");
  const current = yield* nukoReadVoice();
  const edited = nukoApplyInstructionsEdits(current, input.edits);
  if ("error" in edited) return yield* failure(edited.error);
  const next = edited.text.endsWith("\n") ? edited.text : `${edited.text}\n`;
  if (next.trim() === "") return yield* failure("That would leave the voice profile blank.");
  if (next.length > BOT_FILE_MAX_CHARS) {
    return yield* failure(
      `That would make the voice profile longer than ${BOT_FILE_MAX_CHARS} characters.`,
    );
  }
  if (next === current) return { next: "Nothing to propose." };
  const problem = nukoVoiceEditProblem(lineDiff(lines(current), lines(next)).added);
  if (problem !== null) return yield* failure(problem);
  const removal = nukoInstructionsRemoval(current, next);
  if (nukoRemovesMost(removal)) {
    return yield* failure(
      `This would remove ${removal.lines} of the ${removal.of} lines of the voice profile. Change only the lines your finding is about.`,
    );
  }
  const reason = nukoClip(input.reason, 300);
  const proposalId = yield* chat.value
    .propose({ botThreadId: callerId, base: current, proposed: next, reason, target: "voice" })
    .pipe(Effect.mapError((error) => failure(error.message)));
  return {
    nukoChat: { kind: "instructions" as const, proposalId, reason, target: "voice" as const },
    next: renderOwnerText(
      "{{Owner}} sees the change with Update and Not now in your chat. Do not apply it another way.",
    ),
  };
});

export const nukoBotVoiceHandler = McpToolAccess.actsAsCaller(nukoBotVoiceAction);
