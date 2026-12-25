import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as BotService from "../../bots/BotService.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoClip } from "../botChat/clip.ts";
import { nukoNeedsOwnersTurn } from "../answersOwnTurn.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import { renderOwnerText } from "../owner.ts";
import {
  ensurePromisesTable,
  countOpenPromises,
  findOpenPromise,
  insertPromise,
  listOpenPromises,
  searchOpenPromises,
  type PromiseRow,
  settlePromise,
} from "./store.ts";

const Line = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

const Parameters = Schema.Struct({
  action: Schema.Literals(["list", "add", "done"]),
  text: Schema.optional(
    Line.annotate({
      description:
        "add: what {{owner}} promised, in {{their}} words, short. done: what is done, when it is a promise from {{their}} sent mail (the brief's line).",
    }),
  ),
  who: Schema.optional(Line.annotate({ description: "add: the person {{they}} promised it to." })),
  due: Schema.optional(
    Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)).annotate({
      description: "add: YYYY-MM-DD, when {{they}} gave a day.",
    }),
  ),
  promiseId: Schema.optional(Schema.String.annotate({ description: "done: an id from list." })),
  query: Schema.optional(
    Line.annotate({
      description: "list: words from a promise or its person, to find one past the first 30.",
    }),
  ),
  note: Schema.optional(
    Line.annotate({ description: "done: how it was done, or that {{owner}} said it is." }),
  ),
});

const PromiseView = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  who: Schema.String,
  due: Schema.NullOr(Schema.String),
  madeAt: Schema.String,
});

/** Listed to Bots only, like upstream's t3_bot_ tools. */
export const NukoBotPromises = Tool.make("t3_bot_promises", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BotService.BotService,
    SqlClient.SqlClient,
  ],
  description:
    "What {{owner}} promised other people, for {{their}} morning brief. add records a promise {{they}} made in a message to you (to whom, what, and the day if {{they}} gave one). done settles one when {{they}} {{verb:says|say}} it is done: a promiseId from list, or for a promise from {{their}} sent mail, its text. Both work only in a turn {{their}} own message started: when {{their}} morning brief lists a promise under Done, {{they}} {{verb:confirms|confirm}} it first. Never send or draft anything for a promise unless {{they}} {{verb:asks|ask}}.",
  parameters: Parameters,
  success: Schema.Struct({
    promises: Schema.Array(PromiseView),
    next: Schema.optional(Schema.String),
  }),
})
  .annotate(Tool.Title, "{{Owner's}} promises")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromNonBots);

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const view = (row: PromiseRow) => ({
  id: row.id,
  text: row.text,
  who: row.who,
  due: row.due,
  madeAt: row.made_at,
});

export const nukoBotPromisesAction = Effect.fn("Nuko.botPromises")(function* (
  input: typeof Parameters.Type,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const bots = yield* BotService.BotService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const callerId = scope.thread?.subagent === true ? undefined : scope.thread?.threadId;
  if (callerId === undefined || !(yield* bots.isBot(callerId))) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: renderOwnerText("Only a Bot keeps {{owner's}} promises."),
    });
  }
  const unreadable = () => failure(renderOwnerText("{{Owner's}} promises could not be read."));
  yield* ensurePromisesTable(sql).pipe(Effect.mapError(unreadable));
  const list = listOpenPromises(sql).pipe(
    Effect.map((rows) => rows.map(view)),
    Effect.mapError(unreadable),
  );
  if (input.action === "list") {
    if (input.query !== undefined) {
      const found = yield* searchOpenPromises(sql, input.query).pipe(Effect.mapError(unreadable));
      return { promises: found.map(view) };
    }
    const promises = yield* list;
    const open = yield* countOpenPromises(sql).pipe(Effect.mapError(unreadable));
    return open > promises.length
      ? {
          promises,
          next: `${open - promises.length} more open promises are not listed: pass query with words from the one you need.`,
        }
      : { promises };
  }

  // Text from a worker, a web page or mail must not put words in the owner's mouth, so only his own
  // message records or settles a promise. A brief that read mail is such text too.
  const turn = yield* nukoCallerTurn(threads, callerId);
  if (turn.runId === null) return yield* failure("This turn could not be read.");
  if (!turn.byOwner) {
    return yield* failure(
      yield* nukoNeedsOwnersTurn(
        threads,
        callerId,
        renderOwnerText(
          "Only a turn {{owner's}} own message started can record or settle {{their}} promises. When {{their}} morning brief lists one under Done, ask {{them}} to confirm it.",
        ),
      ),
    );
  }
  const at = DateTime.formatIso(yield* DateTime.now);
  const id = (yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
  )).slice(0, 8);
  const sourceRef = `${callerId}:${turn.ownerMessageId ?? turn.runId}`;

  if (input.action === "add") {
    if (input.text === undefined || input.who === undefined) {
      return yield* failure(renderOwnerText("add needs text (what {{they}} promised) and who."));
    }
    const text = nukoClip(input.text, 300);
    const who = nukoClip(input.who, 300);
    const existing = yield* findOpenPromise(sql, sourceRef, text, who).pipe(
      Effect.mapError(unreadable),
    );
    if (existing === null) {
      yield* insertPromise(sql, {
        id,
        bot_thread_id: callerId,
        text,
        who,
        source: "chat",
        source_ref: sourceRef,
        made_at: at,
        due: input.due ?? null,
        state: "open",
        done_at: null,
        done_note: null,
      }).pipe(Effect.mapError(unreadable));
    }
    return {
      promises: yield* list,
      next: renderOwnerText("It shows in {{their}} morning brief until it is done."),
    };
  }

  const note = nukoClip(input.note ?? renderOwnerText("{{Owner}} said it is done."), 300);
  if (input.promiseId !== undefined) {
    const settled = yield* settlePromise(sql, input.promiseId, at, note).pipe(
      Effect.mapError(unreadable),
    );
    if (!settled) return yield* failure(`No open promise ${input.promiseId}. List them first.`);
    return { promises: yield* list };
  }
  if (input.text === undefined) {
    return yield* failure("done needs a promiseId from list, or the text of a promise from mail.");
  }
  // A promise read from his sent mail is not stored; the note keeps the brief from listing it again.
  yield* insertPromise(sql, {
    id,
    bot_thread_id: callerId,
    text: nukoClip(input.text, 300),
    who: "",
    source: "mail",
    source_ref: sourceRef,
    made_at: at,
    due: null,
    state: "done",
    done_at: at,
    done_note: note,
  }).pipe(Effect.mapError(unreadable));
  return { promises: yield* list };
});

export const nukoBotPromisesHandler = McpToolAccess.actsAsCaller(nukoBotPromisesAction);
