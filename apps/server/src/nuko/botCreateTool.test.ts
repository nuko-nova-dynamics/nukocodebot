import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect } from "vite-plus/test";

import * as BotService from "../bots/BotService.ts";
import { makeOrchestration, model, provideBots } from "../bots/BotTestkit.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { nukoIsJulioMessage } from "./botCreateTool.ts";

describe("t3_bot_create", () => {
  it("counts only a message Julio typed as one that may create a Bot", () => {
    expect(nukoIsJulioMessage({ createdBy: "user", creationSource: "web" })).toBe(true);
    expect(nukoIsJulioMessage({ createdBy: "user", creationSource: "mobile" })).toBe(true);
    expect(nukoIsJulioMessage({ createdBy: "agent", creationSource: "web" })).toBe(false);
    expect(
      nukoIsJulioMessage({
        createdBy: "user",
        creationSource: "web",
        senderThreadId: ThreadId.make("bot-ada"),
      }),
    ).toBe(false);
  });

  it.effect("does not count a new Bot's generated first message as Julio's", () => {
    const orchestration = makeOrchestration();
    const firstMessages: Array<Parameters<typeof nukoIsJulioMessage>[0]> = [];
    // The launch stamps the thread's createdBy and creationSource on its first message.
    const recordingLaunch = Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) =>
        Effect.sync(() => {
          orchestration.addThread(input.threadId!, { botConfig: input.botConfig ?? null });
          if (input.initialMessage !== undefined) {
            firstMessages.push({
              createdBy: input.createdBy,
              creationSource: input.creationSource,
            });
          }
          return { threadId: input.threadId! } as ThreadLaunchService.ThreadLaunchResult;
        }),
    });
    return Effect.gen(function* () {
      const bots = yield* BotService.BotService;
      yield* bots.create({
        title: "Ada",
        instructions: "Look after acme/web.",
        modelSelection: model,
      });
      const source = orchestration.addThread("thread:source");
      yield* bots.start({ threadId: source.id });
      assert.strictEqual(firstMessages.length, 2);
      for (const message of firstMessages) assert.isFalse(nukoIsJulioMessage(message));
    }).pipe(
      provideBots({ ...orchestration, layer: Layer.merge(orchestration.layer, recordingLaunch) }),
    );
  });
});
