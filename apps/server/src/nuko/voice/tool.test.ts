import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  type ThreadBotConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeOrchestration, provideBots } from "../../bots/BotTestkit.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as NukoBotChat from "../botChat/BotChatService.ts";
import { NUKO_DEFAULT_VOICE } from "./store.ts";
import { nukoBotVoiceAction, nukoVoiceEditProblem } from "./tool.ts";

const botId = ThreadId.make("bot-nico");

const world = () => {
  const orchestration = makeOrchestration();
  const bot = orchestration.addThread(botId, {
    botConfig: {} as ThreadBotConfig,
    activeRunId: RunId.make("run-1"),
  });
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
    getThreadShell: () => Effect.succeed({ ...bot } as never),
    getThreadRecords: () => Effect.succeed({ messages: [] } as never),
  });
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        capabilities: new Set(["orchestration"] as const),
        issuedAt: 1,
        requestNamespace: "voice-test",
        client: undefined,
        thread: {
          threadId: botId,
          providerSessionId: "provider-bot",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          bot: true,
        },
      }),
      Effect.provide(
        Layer.effect(NukoBotChat.NukoBotChat, NukoBotChat.make({})).pipe(
          Layer.provide(SqlitePersistence.layerMemory),
        ),
      ),
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, threads) }),
    );
};

it.effect(
  "proposes an edit to the default voice as a card, and refuses one that drops most of it",
  () => {
    const run = world();
    return Effect.gen(function* () {
      const line =
        "- Short and plain: a few lines. No filler, no recap, no padding. A five-paragraph reply is too wordy.";
      assert.include(NUKO_DEFAULT_VOICE, line);
      const proposed = yield* nukoBotVoiceAction({
        edits: [{ oldText: line, newText: `${line}\n- No sign-off.` }],
        reason: "You cut every sign-off.",
      });
      assert.deepStrictEqual(
        proposed.nukoChat?.kind === "instructions" && proposed.nukoChat.target,
        "voice",
      );
      const chat = yield* NukoBotChat.NukoBotChat;
      const state = yield* chat.subscribe(botId).pipe(Stream.runHead);
      const card = state._tag === "Some" ? state.value.proposals[0] : undefined;
      assert.deepStrictEqual([card?.target, card?.added], ["voice", ["- No sign-off."]]);
      const wipe = yield* Effect.flip(
        nukoBotVoiceAction({
          edits: [{ oldText: NUKO_DEFAULT_VOICE.trimEnd(), newText: "Be brief." }],
          reason: "Simpler.",
        }),
      );
      assert.include(wipe.message, "would remove");
    }).pipe(run);
  },
);

it("keeps mail out of the profile: short rules and short anonymised examples only", () => {
  assert.isNull(
    nukoVoiceEditProblem(['- No sign-off. Start with the answer, e.g. "Friday works."']),
  );
  assert.include(
    nukoVoiceEditProblem(["- Write to ana@ruiz.test first."]) ?? "",
    "email addresses",
  );
  assert.include(nukoVoiceEditProblem(["- Call 305 555 0199 back."]) ?? "", "phone numbers");
  assert.include(nukoVoiceEditProblem(["- See https://example.com/thread."]) ?? "", "links");
  assert.include(
    nukoVoiceEditProblem([
      `- e.g. "${"Thanks for the call, here is everything we talked about ".repeat(3)}"`,
    ]) ?? "",
    "Keep",
  );
  assert.include(
    nukoVoiceEditProblem(Array.from({ length: 7 }, (_, i) => `- Rule ${i}.`)) ?? "",
    "at most",
  );
});
