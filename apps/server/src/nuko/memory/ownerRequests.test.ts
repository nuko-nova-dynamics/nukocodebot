import { expect, it } from "@effect/vitest";
import {
  MessageId,
  ProviderInstanceId,
  TextGenerationError,
  ThreadId,
  type ThreadBotConfig,
} from "@t3tools/contracts";
import type { ToolFreeClassifierCall } from "../alreadyHandled/modelFallback.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as BotMemory from "./BotMemory.ts";
import { labelWaitingRequests } from "./labelOwnerRequests.ts";
import { attachOwnerRequestStore } from "./ownerRequests.ts";
import { makeTurnMemory } from "./turnMemory.ts";

const botId = ThreadId.make("fixture-owner-requests");
const bot: ThreadBotConfig = { enabled: true, muteChildren: false };
const settings = {
  honcho: { url: new URL("https://honcho-requests.invalid/"), workspace: "nuko", userPeer: "alex" },
};
const said = "2026-12-04T07:00:00.000Z";
const errand = "alex wants a status update on the gallery move.";
const preference = "alex wants gallery updates sent as one short message.";
const fact = "alex has a gallery in Miami.";
const long = `alex wants the gallery invoice sent. ${"It lists each frame. ".repeat(25)}Invoices always go out by email.`;
const query = "What is new with the gallery?";

const conclusions = [errand, preference, fact, long].map((content, index) => ({
  id: `c${index + 1}`,
  content,
  created_at: said,
}));
const fetch: typeof globalThis.fetch = async () => Response.json(conclusions);

const model = { instanceId: ProviderInstanceId.make("opencode"), model: "small" };
const modelFinds =
  (certainty: Readonly<Record<string, number>>): ToolFreeClassifierCall =>
  ({ prompt }) =>
    Effect.succeed({
      findings: prompt.split("\n").flatMap((row) =>
        Object.entries(certainty)
          .filter(([line]) => row.endsWith(`. ${line}`))
          .map(([, severity]) => ({
            kind: "once",
            severity,
            machine: "none",
            threadId: row.split(".")[0]!,
            evidence: "once",
            suggestedAction: "none",
          })),
      ),
    });
const modelIsDown: ToolFreeClassifierCall = () =>
  Effect.fail(new TextGenerationError({ operation: "generateDayReview", detail: "down" }));

it.effect("stops showing the owner's one-time request after two days, and nothing else", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* attachOwnerRequestStore(sql);
    const memory = BotMemory.make(settings, () => Effect.succeed(bot));
    const turnMemory = makeTurnMemory(settings, { background: () => Effect.void });
    const shown = Effect.gen(function* () {
      const message = {
        id: MessageId.make("fixture-gallery"),
        role: "user",
        text: query,
        runId: null,
        streaming: false,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const prompt = yield* turnMemory(botId, message, [], "Prompt");
      return [errand, preference, fact].filter((line) => prompt.includes(line));
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    yield* TestClock.setTime(Date.parse("2026-12-05T07:00:00.000Z"));
    expect(yield* shown).toEqual([errand, preference, fact]);
    yield* labelWaitingRequests(sql, [model], modelIsDown);
    yield* labelWaitingRequests(
      sql,
      [model],
      modelFinds({ [errand]: 90, [preference]: 89, [long]: 95 }),
    );
    expect(yield* shown).toEqual([errand, preference, fact]);

    yield* TestClock.setTime(Date.parse("2026-12-06T07:00:00.000Z"));
    expect(yield* shown).toEqual([preference, fact]);
    const search = yield* memory
      .recall(botId, query)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    expect(search.matches.at(-1)).toMatchObject({ text: errand, stale: "old status" });
    expect(search.matches.find(({ text }) => text === long)?.stale).toBeUndefined();

    yield* attachOwnerRequestStore(sql);
    expect(yield* shown).toEqual([preference, fact]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
