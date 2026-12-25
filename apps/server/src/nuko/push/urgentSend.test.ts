import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import type { PushOutboxSendResult } from "../notifications/userDeliveryOutbox.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { NukoPushEventDelivery } from "./events.ts";
import {
  classifyApnsPushResponse,
  makeNukoUrgentPusher,
  NukoPush,
  type NukoUrgentPushResult,
} from "./service.ts";
import { NukoBotSecretReader, SecretUnreadable } from "./secretReader.ts";
import { nukoDeliverUrgentSend } from "./urgentSend.ts";

const botId = ThreadId.make("thread:jwc");
const environmentId = EnvironmentId.make("env:hermes-home");
const now = Date.parse("2026-12-17T12:43:21.000Z");
const bot = {
  ...McpToolAccessTestkit.liveThreadShell(botId),
  title: "JWC",
  botConfig: { enabled: true, muteChildren: false },
} as OrchestrationV2ThreadShell;

const pusher = (
  send: (delivery: NukoPushEventDelivery) => PushOutboxSendResult,
  thread: OrchestrationV2ThreadShell = bot,
) => {
  const sent: Array<{ token: string; delivery: NukoPushEventDelivery }> = [];
  const sendUrgent = makeNukoUrgentPusher({
    environmentId,
    getThreadShell: () => Effect.succeed(thread),
    listTargets: () => Effect.succeed([{ token: "8c329f26aa", registeredAt: now - 1 }]),
    sendToTarget: (target, delivery) =>
      Effect.sync(() => {
        sent.push({ token: target.token, delivery });
        return send(delivery);
      }),
  });
  return { sent, sendUrgent };
};

it.effect(
  "gives an urgent message to APNs as a Time Sensitive alert for the registered iPhone",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const { sent, sendUrgent } = pusher(() => ({ status: "sent" }));
      const result = yield* sendUrgent({
        botThreadId: botId,
        text: "The JWC app crashes on iPhone.",
        collapseId: "nuko-u:1",
        failedNight: false,
      });

      assert.deepStrictEqual(result, { state: "delivered", devices: 1 });
      assert.strictEqual(sent.length, 1);
      const { token, delivery } = sent[0]!;
      assert.strictEqual(token, "8c329f26aa");
      assert.strictEqual(delivery.kind, "alert");
      if (delivery.kind !== "alert") return;
      assert.strictEqual(delivery.payload.aps["interruption-level"], "time-sensitive");
      assert.strictEqual(delivery.payload.aps.alert.body, "The JWC app crashes on iPhone.");
      assert.strictEqual(delivery.expiration, now / 1_000 + 60 * 60);
    }),
);

it.effect("reports an alert APNs refused as failed, never as delivered", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const { sendUrgent } = pusher(() =>
      classifyApnsPushResponse({ status: 403, reason: "InvalidProviderToken" }),
    );
    const result = yield* sendUrgent({
      botThreadId: botId,
      text: "Down.",
      collapseId: "nuko-u:2",
      failedNight: false,
    });
    assert.deepStrictEqual(result, {
      state: "failed",
      devices: 1,
      failed: 1,
      reason: "403 InvalidProviderToken",
      retryable: false,
    });
  }),
);

const webhookUrl = "https://sidetone.test/hooks/whk_test";

const layer = (input: {
  readonly webhook: string;
  readonly push: NukoUrgentPushResult;
  readonly posts: Array<{ url: string; body: Record<string, unknown> }>;
  readonly notifications?: Record<string, unknown>;
  readonly settingsFail?: boolean;
  readonly unreadable?: string;
  readonly told?: Array<string>;
}) =>
  Layer.mergeAll(
    Layer.succeed(NukoPush, {
      sendUrgent: () => Effect.succeed(input.push),
      pagingBroken: (why: string) => Effect.sync(() => void input.told?.push(why)),
    } as unknown as NukoPush["Service"]),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: () =>
        Effect.succeed({
          ...bot,
          botConfig: { ...bot.botConfig, notifications: input.notifications },
        }),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    input.settingsFail === true
      ? Layer.succeed(ServerSettings.ServerSettingsService, {
          getSettings: Effect.fail("settings unreadable"),
        } as unknown as ServerSettings.ServerSettingsService["Service"])
      : ServerSettings.layerTest({
          nukoUrgentSidetoneSecret: input.webhook === "" ? "" : "SIDETONE_URGENT_WEBHOOK_URL",
        }),
    Layer.succeed(NukoBotSecretReader, (name: string) =>
      name === "SIDETONE_URGENT_WEBHOOK_URL" && input.unreadable === undefined
        ? Effect.succeed(input.webhook)
        : Effect.fail(new SecretUnreadable({ why: input.unreadable ?? "no such secret" })),
    ),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
        Effect.sync(() => {
          const body = request.body as unknown as { readonly body: Uint8Array };
          input.posts.push({
            url: request.url,
            body: JSON.parse(new TextDecoder().decode(body.body)) as Record<string, unknown>,
          });
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ pageId: "page_1", delivered: 1 }), {
              status: 201,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    ),
  );

const send = {
  threadId: botId,
  runId: "run:2226",
  message: "The JWC app crashes on iPhone.",
  failedNight: false,
};

it.effect("pages the Sidetone on-call group once per send key and says so in the reply", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  return Effect.gen(function* () {
    const first = yield* nukoDeliverUrgentSend(send);
    yield* nukoDeliverUrgentSend(send);

    assert.isTrue(first.pushed);
    assert.include(first.message, "APNs) accepted it as Time Sensitive for 1 iPhone");
    assert.include(first.message, "Sidetone: paged the on-call group (page page_1).");
    assert.strictEqual(posts.length, 2);
    assert.strictEqual(posts[0]!.url, webhookUrl);
    assert.deepInclude(posts[0]!.body, {
      title: "JWC",
      body: send.message,
      urgency: "high",
    });
    assert.match(String(posts[0]!.body.dedupKey), /^nuko-urgent:[0-9a-f]{40}$/);
    assert.strictEqual(posts[1]!.body.dedupKey, posts[0]!.body.dedupKey);
  }).pipe(
    Effect.provide(layer({ webhook: webhookUrl, push: { state: "delivered", devices: 1 }, posts })),
  );
});

it.effect("raises no page when no Sidetone webhook is set, and reports a skipped alert", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  return Effect.gen(function* () {
    const result = yield* nukoDeliverUrgentSend(send);
    assert.strictEqual(posts.length, 0);
    assert.isFalse(result.pushed);
    assert.strictEqual(
      result.message,
      "Accepted for this thread. Phone alert: not sent. No iPhone is registered for push here.",
    );
  }).pipe(
    Effect.provide(
      layer({ webhook: "", push: { state: "skipped", reason: "no_registered_iphone" }, posts }),
    ),
  );
});

it.effect(
  "keeps an alert one iPhone accepted from being sent again when another refused it",
  () => {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    return Effect.gen(function* () {
      const result = yield* nukoDeliverUrgentSend(send);
      assert.isTrue(result.pushed);
      assert.strictEqual(
        result.message,
        "Accepted for this thread. Phone alert: APNs did not take it for 1 of 2 iPhones (403 BadTopic).",
      );
    }).pipe(
      Effect.provide(
        layer({
          webhook: "",
          push: {
            state: "failed",
            devices: 2,
            failed: 1,
            reason: "403 BadTopic",
            retryable: false,
          },
          posts,
        }),
      ),
    );
  },
);

it.effect("masks a message that looks like it holds a secret before it goes to Sidetone", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  return Effect.gen(function* () {
    yield* nukoDeliverUrgentSend({
      ...send,
      message: "Set api_key=abcdef1234567890 in the service file",
    });
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0]!.body.body, "Sent you an urgent message. Open Nuko to read it.");
  }).pipe(
    Effect.provide(layer({ webhook: webhookUrl, push: { state: "delivered", devices: 1 }, posts })),
  );
});

it.effect("raises no page when the Bot's message notifications are off", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  return Effect.gen(function* () {
    yield* nukoDeliverUrgentSend(send);
    assert.strictEqual(posts.length, 0);
  }).pipe(
    Effect.provide(
      layer({
        webhook: webhookUrl,
        push: { state: "skipped", reason: "notifications_off" },
        posts,
        notifications: { message: "off" },
      }),
    ),
  );
});

it.effect(
  "follows the failed-night setting for the chief's urgent send from a failed-night wake",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const chief = {
        ...bot,
        botConfig: {
          enabled: true,
          muteChildren: false,
          chief: true,
          notifications: { failedNight: "off" },
        },
      } as OrchestrationV2ThreadShell;
      const { sent, sendUrgent } = pusher(() => ({ status: "sent" }), chief);
      const result = yield* sendUrgent({
        botThreadId: botId,
        text: "The night failed.",
        collapseId: "nuko-u:3",
        failedNight: true,
      });
      assert.deepStrictEqual(result, { state: "skipped", reason: "notifications_off" });
      assert.strictEqual(sent.length, 0);
    }),
);

it.effect("keeps an accepted phone alert when the paging settings cannot be read", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  return Effect.gen(function* () {
    const result = yield* nukoDeliverUrgentSend(send);
    assert.isTrue(result.pushed);
    assert.include(result.message, "APNs) accepted it as Time Sensitive for 1 iPhone");
    assert.strictEqual(posts.length, 0);
  }).pipe(
    Effect.provide(
      layer({
        webhook: webhookUrl,
        push: { state: "delivered", devices: 1 },
        posts,
        settingsFail: true,
      }),
    ),
  );
});

it.effect("tells the chief in plain words why a real page failed", () => {
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const told: Array<string> = [];
  const why = "this server's 1Password account can't see the vault Agent Secrets";
  return Effect.gen(function* () {
    const result = yield* nukoDeliverUrgentSend(send);
    assert.include(result.message, `Sidetone: the page failed (${why}).`);
    assert.deepStrictEqual(told, [why]);
    assert.strictEqual(posts.length, 0);
  }).pipe(
    Effect.provide(
      layer({
        webhook: webhookUrl,
        push: { state: "delivered", devices: 1 },
        posts,
        unreadable: why,
        told,
      }),
    ),
  );
});
