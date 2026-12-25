import { beforeEach, assert, describe, it } from "@effect/vitest";
import { EnvironmentId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { Provider, Story, type Steps, Thread } from "../../../../testkit/story/Story.ts";
import * as McpHttpServer from "../../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { nukoRunLive } from "../../botCallsInFlight.ts";
import { searchBotHistory } from "../../memory/HistorySearchService.ts";
import { nukoLoadRunHumanReplies } from "../../notifications/messagedKind.ts";
import { NukoPush } from "../../push/service.ts";
import { answers, createsBots, ownerStarts } from "./ownerChat.testkit.ts";
import { swapBotDecidesOffTheRecord } from "../../memory/offTheRecord/switch.ts";

beforeEach(() => swapBotDecidesOffTheRecord(false));

const OFF_RECORD = "Off the record: is the disk full?";
const FINDING = "The backup disk is 81% full.";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "delegated-off-record", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "delegated-off-record", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const layerSendToUser = McpHttpServer.layerMessageToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(NukoPush, {
        sendUrgent: () => Effect.succeed({ state: "delivered", devices: 1 }),
      } as unknown as NukoPush["Service"]),
      ServerSettings.layerTest(),
      FetchHttpClient.layer,
    ),
  ),
);

const WAYS = { list: { listOnly: true }, alert: {}, urgent: { urgent: true } };
const EVERY_WAY = Object.keys(WAYS);

const activeRunOf = Effect.fnUntraced(function* (bot: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return (yield* threads.getThreadShell(bot))!.activeRunId!;
});

const waysTheFindingIsSent = Effect.fnUntraced(function* (bot: ThreadId) {
  const server = yield* McpServer.McpServer;
  yield* nukoRunLive(bot, yield* activeRunOf(bot));
  const sent: Array<string> = [];
  for (const [way, how] of Object.entries(WAYS)) {
    const result = yield* server
      .callTool({ name: "send_to_user", arguments: { message: FINDING, ...how } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env:delegated-off-record"),
          requestNamespace: `session:${bot}`,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          client: undefined,
          thread: {
            threadId: bot,
            bot: true,
            providerSessionId: `session:${bot}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    if (result.isError !== true) sent.push(way);
  }
  return sent;
}, Effect.provide(layerSendToUser));

const delegates = (from: ThreadId, child: ThreadId, task: string): ReadonlyArray<Steps> => [
  Story.when(Thread.delegate(from, task, { as: child, completionWake: "always" })),
  Story.turnStarts(child),
  Story.emit(Provider.turnCompleted(from)),
];

const reports = (child: ThreadId, to: ThreadId, result: string): ReadonlyArray<Steps> => [
  ...answers(child, result),
  Story.turnStarts(to, new RegExp(result)),
];

const joinsAnOrdinaryTurn = (child: ThreadId, bot: ThreadId): ReadonlyArray<Steps> => [
  Story.advance("61 minutes"),
  Story.when(Thread.send(bot, "Who is coming on Friday?")),
  Story.call(Provider.startTurn, { threadId: bot, text: /Friday/ }),
  ...answers(child, "DISK_READ"),
  Story.advance("2 seconds"),
  Story.succeed(Provider.startTurn),
  Story.emit(Provider.turnRunning(bot)),
  Story.advance("1 second"),
  Story.call(Provider.steerTurn, { threadId: bot, text: /DISK_READ/ }),
  Story.succeed(Provider.steerTurn),
];

const outcomeOf = Effect.fnUntraced(function* (
  bot: ThreadId,
  name: string,
  ...steps: ReadonlyArray<Steps>
) {
  let sent: ReadonlyArray<string> = [];
  let inChat: ReadonlyArray<string> = [];
  let found = 0;
  let run: RunId;
  yield* Story.make({ name, openEnded: true })(
    ...createsBots(bot),
    ...steps,
    Story.perform(
      "the Bot sends what it found",
      Effect.gen(function* () {
        run = yield* activeRunOf(bot);
        sent = yield* waysTheFindingIsSent(bot);
      }),
    ),
    ...answers(bot, FINDING),
    Story.perform(
      "what the owner and the Bot see later",
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        inChat = (yield* nukoLoadRunHumanReplies(store, bot, run)).map(({ text }) => text);
        const sql = yield* SqlClient.SqlClient;
        found = (yield* searchBotHistory(sql, { botThreadId: bot, query: "backup disk" })).hits
          .length;
      }),
    ),
  );
  return { sent, inChat, found };
});

const onlyInTheChat = { sent: [], inChat: [FINDING], found: 0 };

describe("work the owner asked for off the record and the Bot delegated", () => {
  // Regression for #438
  it.effect("#438 reaches the Bot and the owner's chat, but no list, alert or history search", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-private");
      const child = Thread.ref("private-child");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-private",
        ...ownerStarts(bot, OFF_RECORD),
        ...delegates(bot, child, "Read the disk"),
        ...reports(child, bot, "DISK_READ"),
      );
      assert.deepEqual(outcome, onlyInTheChat);
    }),
  );

  // Regression for #438
  it.effect("#438 stays private when the turn about it delegates again", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-private-again");
      const first = Thread.ref("private-first");
      const second = Thread.ref("private-second");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-private-again",
        ...ownerStarts(bot, OFF_RECORD),
        ...delegates(bot, first, "Read the disk"),
        ...reports(first, bot, "DISK_READ"),
        ...delegates(bot, second, "Read the backups"),
        ...reports(second, bot, "BACKUPS_READ"),
      );
      assert.deepEqual(outcome, onlyInTheChat);
    }),
  );

  // Regression for #438
  it.effect("#438 stays private when the delegated thread delegates part of it", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-private-nested");
      const child = Thread.ref("nested-child");
      const grandchild = Thread.ref("nested-grandchild");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-private-nested",
        ...ownerStarts(bot, OFF_RECORD),
        ...delegates(bot, child, "Read the disk"),
        ...delegates(child, grandchild, "Read one folder"),
        ...reports(grandchild, child, "FOLDER_READ"),
        ...reports(child, bot, "DISK_READ"),
      );
      assert.deepEqual(outcome, onlyInTheChat);
    }),
  );

  // Regression for #438
  it.effect("#438 stays private when the owner went off the record a message earlier", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-private-session");
      const child = Thread.ref("session-child");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-private-session",
        ...ownerStarts(bot, "Off the record from here on."),
        ...answers(bot, "Understood."),
        Story.advance("1 minute"),
        ...ownerStarts(bot, "Is the disk full?"),
        ...delegates(bot, child, "Read the disk"),
        ...reports(child, bot, "DISK_READ"),
      );
      assert.deepEqual(outcome, onlyInTheChat);
    }),
  );

  // Regression for #438
  it.effect("#438 leaves ordinary work visible when the owner goes off the record later", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-later-session");
      const child = Thread.ref("later-child");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-later-session",
        ...ownerStarts(bot, "Is the disk full?"),
        ...delegates(bot, child, "Read the disk"),
        Story.advance("1 minute"),
        ...ownerStarts(bot, "Off the record: who is coming on Friday?"),
        ...answers(bot, "Nobody yet."),
        ...reports(child, bot, "DISK_READ"),
      );
      assert.deepEqual(outcome, { sent: EVERY_WAY, inChat: [FINDING], found: 1 });
    }),
  );

  // Regression for #475
  it.effect(
    "#475 stays private when it joins an ordinary turn of the owner, whose answer shows",
    () =>
      Effect.gen(function* () {
        const bot = Thread.ref("bot-private-joins");
        const child = Thread.ref("joins-child");
        const outcome = yield* outcomeOf(
          bot,
          "delegated-private-joins",
          ...ownerStarts(bot, OFF_RECORD),
          ...delegates(bot, child, "Read the disk"),
          ...joinsAnOrdinaryTurn(child, bot),
        );
        assert.deepEqual(outcome, onlyInTheChat);
      }),
  );

  // Regression for #475
  it.effect("#475 lets new work from an ordinary turn alert, though private work joined it", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-new-work");
      const child = Thread.ref("private-before");
      const next = Thread.ref("new-work");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-new-work",
        ...ownerStarts(bot, OFF_RECORD),
        ...delegates(bot, child, "Read the disk"),
        ...joinsAnOrdinaryTurn(child, bot),
        ...delegates(bot, next, "Read the guest list"),
        ...reports(next, bot, "GUESTS_READ"),
      );
      assert.deepEqual(outcome.sent, ["alert", "urgent"]);
      assert.deepEqual(outcome.inChat, [FINDING]);
    }),
  );

  // Regression for #438
  it.effect("#438 leaves work from an ordinary turn as visible as before", () =>
    Effect.gen(function* () {
      const bot = Thread.ref("bot-ordinary");
      const child = Thread.ref("ordinary-child");
      const outcome = yield* outcomeOf(
        bot,
        "delegated-ordinary",
        ...ownerStarts(bot, "Is the disk full?"),
        ...delegates(bot, child, "Read the disk"),
        ...reports(child, bot, "DISK_READ"),
      );
      assert.deepEqual(outcome, { sent: EVERY_WAY, inChat: [FINDING], found: 1 });
    }),
  );
});
