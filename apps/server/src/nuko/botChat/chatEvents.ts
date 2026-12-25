import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotChatEvent } from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { nukoCallerTurn } from "../callerTurn.ts";
import type { SaveReceipt } from "../memory/BotMemory.ts";
import { NukoBotChat } from "./BotChatService.ts";
import { nukoClip } from "./clip.ts";

/**
 * Runs a memory save and returns the chat line for it. In a turn the owner started, the save gets an
 * id the chat's Undo can find it by in every engine; other turns show the line without Undo.
 */
export const nukoMemorySaved = Effect.fn("Nuko.memorySaved")(function* <E, R>(
  caller: ThreadId,
  memory: "own" | "shared",
  text: string,
  save: (saveId: string | undefined) => Effect.Effect<SaveReceipt, E, R>,
) {
  const chat = yield* Effect.serviceOption(NukoBotChat);
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { byOwner } = yield* nukoCallerTurn(threads, caller);
  const saveId =
    Option.isSome(chat) && byOwner
      ? yield* chat.value.newSaveId.pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const { hindsightBank, destinations, knowledgeId } = yield* save(saveId);
  const recorded =
    saveId !== undefined && Option.isSome(chat)
      ? yield* chat.value
          .recordSave({
            saveId,
            botThreadId: caller,
            memory,
            text,
            hindsightBank,
            destinations,
            knowledgeId,
          })
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
      : false;
  return {
    kind: "memory",
    memory,
    text: nukoClip(text, 1_000),
    ...(recorded && saveId !== undefined ? { saveId } : {}),
  } satisfies NukoBotChatEvent;
});
