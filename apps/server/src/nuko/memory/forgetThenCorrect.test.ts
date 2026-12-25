import { afterEach, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadBotConfig } from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";

import * as BotMemory from "./BotMemory.ts";
import { resetMemoryControlStoreForTest } from "./controlRules.ts";
import { graphitiFixture } from "./graphiti.testkit.ts";

const botA = ThreadId.make("bot-forget-a");
const botB = ThreadId.make("bot-forget-b");
const botConfig: ThreadBotConfig = { enabled: true, muteChildren: false };
const WRONG = "The staging deploy server is Falcon and Osprey.";
const RIGHT = [
  { right: "The staging deploy server is Osprey." },
  { right: "The staging deploy server is Falcon." },
];
const RIGHT_REPEATING_WRONG = [
  { right: "The staging deploy server is Osprey (was Falcon and Osprey)." },
  { right: "The staging deploy server is Falcon and Osprey West." },
  { right: "It is not true that the staging deploy server is Falcon and Osprey." },
];

afterEach(() => {
  resetMemoryControlStoreForTest();
});

const setup = Effect.gen(function* () {
  const graphiti = yield* graphitiFixture;
  graphiti.facts.set("nuko-shared", [
    {
      uuid: "wrong",
      fact: WRONG,
      valid_at: null,
      invalid_at: null,
      created_at: "2026-11-28T10:00:00+00:00",
    },
  ]);
  graphiti.facts.set(`nuko-bot-${botA}`, []);
  graphiti.facts.set(`nuko-bot-${botB}`, []);
  const memory = BotMemory.make({ graphiti: graphiti.config }, () => Effect.succeed(botConfig), {
    background: (write) => write,
  });
  const recalls = (bot: ThreadId) =>
    memory
      .recall(bot, "What is the staging deploy server?")
      .pipe(Effect.map(({ matches }) => matches.map(({ text }) => text)));
  return { graphiti, memory, recalls };
});

const lineOf = (text: string) => expect.stringContaining(text);

it.live.each(RIGHT)("a forgotten line stays forgotten after '$right' is saved", ({ right }) =>
  Effect.gen(function* () {
    const { graphiti, memory, recalls } = yield* setup;
    graphiti.setMode("down");
    const receipt = yield* memory.forget(botA, WRONG, "The owner said it is wrong.");
    expect(receipt.unavailable).toEqual(["Graphiti did not answer."]);
    graphiti.setMode("up");
    expect(yield* recalls(botA)).not.toContainEqual(lineOf(WRONG));
    yield* memory.remember(botA, right);
    const after = yield* recalls(botA);
    expect(after).toContainEqual(lineOf(right));
    expect(after).not.toContainEqual(lineOf(WRONG));

    yield* memory.remember(botA, WRONG);
    expect(yield* recalls(botA)).toContainEqual(lineOf(WRONG));
  }),
);

it.live.each([...RIGHT, ...RIGHT_REPEATING_WRONG])(
  "a Bot that forgot the wrong shared line gets '$right'",
  ({ right }) =>
    Effect.gen(function* () {
      const { graphiti, memory, recalls } = yield* setup;
      yield* memory.forget(botA, WRONG, "The owner said it is wrong.");
      const ended = graphiti.ends.map(({ uuid }) => uuid);
      expect(ended).toEqual(["wrong"]);
      graphiti.facts.set("nuko-shared", []);
      yield* memory.share(botB, right);
      expect(yield* recalls(botB)).toContainEqual(lineOf(right));
      expect(yield* recalls(botA)).toContainEqual(lineOf(right));
    }),
);

it.live("a forgotten two-word command stays forgotten when the owner's correction is saved", () =>
  Effect.gen(function* () {
    const { graphiti, memory, recalls } = yield* setup;
    graphiti.facts.set("nuko-shared", []);
    const correction = "Don't use Vercel, use Railway.";
    yield* memory.remember(botA, "Use Vercel.");
    yield* memory.forget(botA, "Use Vercel.", "The owner said it is wrong.");
    yield* memory.remember(botA, correction);
    const after = yield* recalls(botA);
    expect(after).toContainEqual(lineOf(correction));
    expect(after).not.toContainEqual(expect.stringMatching(/(?<!Don't )use vercel\./iu));
  }),
);
