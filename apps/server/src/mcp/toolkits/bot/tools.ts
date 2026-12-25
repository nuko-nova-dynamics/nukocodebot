import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  BotAvatarChoice,
  BotAvatarShape,
  BotNote,
  BotNoteSlug,
  BotNoteSummary,
  BotNoteWriteFields,
  BotWatch,
} from "@t3tools/contracts/bots";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BotService from "../../../bots/BotService.ts";
import { NukoMemoryReadFields, NukoMemoryReadSection } from "../../../nuko/botChain.ts"; // nuko:
import { NukoBotTools } from "../../../nuko/botTools.ts"; // nuko:
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** Listed only to Bot threads; tool search never offers them to others. */
export const BOT_TOOL_PREFIX = "t3_bot_";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
  ],
};
const Saved = Schema.Struct({ saved: Schema.Boolean });
const Watches = Schema.Struct({ watches: Schema.Array(BotWatch) });
const WatchTargetInput = Schema.Struct({
  environmentId: Schema.optional(
    EnvironmentId.annotate({ description: "For a thread on a linked machine." }),
  ),
  threadId: Schema.optional(ThreadId),
  workflowRunId: Schema.optional(
    TrimmedNonEmptyString.annotate({ description: "Instead of `threadId`." }),
  ),
});

const MemoryRead = Tool.make("t3_bot_memory_read", {
  ...shared,
  description:
    "Read your memory: instructions (preferences.md), notes index, watches, other Bots, and Nuko chain/projects/goals/openWork/voice. Pass non-empty `sections` to read only the fields you need; unrequested fields are omitted.",
  parameters: Schema.Struct({
    sections: Schema.optionalKey(
      Schema.Array(NukoMemoryReadSection).check(Schema.isMinLength(1)).annotate({
        description:
          "Optional non-empty subset of sections to return. Omit for the full memory snapshot.",
      }),
    ),
  }),
  success: Schema.Struct({
    instructions: Schema.optional(Schema.String),
    notes: Schema.optional(Schema.Array(BotNoteSummary)),
    watches: Schema.optional(Schema.Array(BotWatch)),
    /** The user's other Bots on this machine, to ask or hand work to with t3_thread_send. */
    bots: Schema.optional(Schema.Array(Schema.Struct({ threadId: ThreadId, name: Schema.String }))),
    ...NukoMemoryReadFields, // nuko:
  }),
})
  .annotate(Tool.Title, "Read Bot memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.botOrMemoryReader); // nuko:

const NoteRead = Tool.make("t3_bot_note_read", {
  ...shared,
  description: "Read one of your notes in full.",
  parameters: Schema.Struct({ slug: BotNoteSlug }),
  success: BotNote,
})
  .annotate(Tool.Title, "Read a Bot note")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const NoteWrite = Tool.make("t3_bot_note_write", {
  ...shared,
  description:
    "Create or replace one note: one topic per note (a project, an effort, a person, a decision log). The title and summary form your index, so make the summary say when the note matters. Read a note before replacing it.",
  parameters: Schema.Struct({
    ...BotNoteWriteFields,
    slug: BotNoteSlug.annotate({ description: "File name, e.g. `release-2-1`." }),
    summary: BotNoteWriteFields.summary.annotate({
      description: "One line for the index: what is in it and when to read it.",
    }),
    body: BotNoteWriteFields.body.annotate({ description: "The whole Markdown note." }),
    until: BotNoteWriteFields.until.annotate({
      description:
        "Optional YYYY-MM-DD date when this temporary note expires; omit to keep existing expiry or pass null to clear it.",
    }),
  }),
  success: Saved,
})
  .annotate(Tool.Title, "Write a Bot note")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const NoteDelete = Tool.make("t3_bot_note_delete", {
  ...shared,
  description: "Delete a note that is no longer useful, or that you merged into another.",
  parameters: Schema.Struct({ slug: BotNoteSlug }),
  success: Saved,
})
  .annotate(Tool.Title, "Delete a Bot note")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const NoteSearch = Tool.make("t3_bot_note_search", {
  ...shared,
  description:
    "Find notes whose title, summary or text contains a phrase (case-insensitive), with the first matching line.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
  success: Schema.Struct({
    matches: Schema.Array(Schema.Struct({ ...BotNoteSummary.fields, excerpt: Schema.String })),
  }),
})
  .annotate(Tool.Title, "Search Bot notes")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const PreferencesAppend = Tool.make("t3_bot_preferences_append", {
  ...shared,
  description:
    "Add one lasting user wish to the instructions in your preferences.md. Quotes and dates go in your note `rule-sources`.",
  parameters: Schema.Struct({
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)).annotate({
      description: "One line: the rule, short and exact.",
    }),
  }),
  success: Saved,
})
  .annotate(Tool.Title, "Add a Bot preference")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const AvatarSet = Tool.make("t3_bot_avatar_set", {
  ...shared,
  description:
    "Choose your avatar: a shape and a color. It shows beside your name in the sidebar and your chat.",
  parameters: Schema.Struct({
    shape: BotAvatarShape,
    color: BotAvatarChoice.fields.color.annotate({ description: "A #rrggbb color." }),
  }),
  success: Saved,
})
  .annotate(Tool.Title, "Set your Bot avatar")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const WatchAdd = Tool.make("t3_bot_watch_add", {
  ...shared,
  description:
    "Wake you when another thread that is not one of your workers, or a local workflow run, finishes or needs input. Ends when it settles. Your workers are always watched.",
  parameters: WatchTargetInput,
  success: Watches,
})
  .annotate(Tool.Title, "Watch a thread or workflow run")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const WatchRemove = Tool.make("t3_bot_watch_remove", {
  ...shared,
  description: "Stop watching a thread or workflow run.",
  parameters: WatchTargetInput,
  success: Watches,
})
  .annotate(Tool.Title, "Stop watching")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

// nuko: one wake for a set of workers instead of one per worker.
const WatchBatch = Tool.make("t3_bot_watch_batch", {
  ...shared,
  description:
    "Wake once when all of these workers have finished, instead of once per worker. A worker that fails, stops or needs input still wakes you at once. Finished workers wait at most 9 minutes for the rest. An empty list ends your batch watches.",
  parameters: Schema.Struct({
    workers: Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        environmentId: Schema.optional(
          EnvironmentId.annotate({ description: "For a worker on a linked machine." }),
        ),
      }),
    ).check(Schema.isMaxLength(50)),
  }),
  success: Schema.Struct({ batchId: Schema.NullOr(Schema.String) }),
})
  .annotate(Tool.Title, "Watch workers as a batch")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

export const BotToolkit = Toolkit.make(
  MemoryRead,
  NoteRead,
  NoteWrite,
  NoteDelete,
  NoteSearch,
  PreferencesAppend,
  AvatarSet,
  WatchAdd,
  WatchRemove,
  WatchBatch, // nuko:
  ...NukoBotTools, // nuko:
);
