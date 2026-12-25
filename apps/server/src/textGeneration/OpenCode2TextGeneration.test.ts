import * as SlowClock from "../../testkit/slowClock.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeURL from "node:url";
import { ChatAttachmentId, ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import type { ProviderReplayEntry } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import type { TextGenerationUsage } from "@t3tools/provider-core/server/textGeneration";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as OpenCode2AdapterTestkit from "../orchestration-v2/Adapters/OpenCode2Adapter.testkit.ts";
import * as OpenCode2Server from "@t3tools/provider-opencode/server/v2/OpenCode2Server";
import * as OpenCode2TextGeneration from "@t3tools/provider-opencode/server/v2/textGeneration";
import { OPENCODE2_TITLE_GENERATION } from "./OpenCode2TextGeneration.fixture.ts";

const layer = TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer));

// nuko: the session.create a tool-free run sends instead of a title's.
const toolFreeSession = (entry: ProviderReplayEntry): ProviderReplayEntry => {
  return {
    ...entry,
    frame: {
      type: "session.create",
      input: {
        title: "Nuko tool-free run",
        location: { directory: "<any>" },
        model: { providerID: "opencode", id: "big-pickle" },
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      },
    },
  } as ProviderReplayEntry;
};

it.layer(layer)("OpenCode2TextGeneration", (it) => {
  it.effect("generates a title in a temporary session on the free tier and removes it", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fileSystem = yield* FileSystem.FileSystem;
      const image = (id: string, name: string, mimeType: string) =>
        ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(id),
          name,
          mimeType,
          sizeBytes: 4,
        });
      const screenshot = image("oc2-title-screenshot", "screen.png", "image/png");
      const missing = image("oc2-title-missing", "missing.png", "image/png");
      const unsupported = image("oc2-title-diagram", "diagram.svg", "image/svg+xml");
      const screenshotPath = host.resolveAttachmentPath(screenshot)!;
      yield* fileSystem.writeFileString(screenshotPath, "data");
      yield* fileSystem.writeFileString(host.resolveAttachmentPath(unsupported)!, "<svg/>");
      const prompts: Array<unknown> = [];
      const server = yield* OpenCode2AdapterTestkit.replayServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
          version: "2.0.18",
          scenario: "opencode2_title_generation",
          entries: [...OPENCODE2_TITLE_GENERATION, { type: "runtime_exit", status: "success" }],
        },
        { onPrompt: (input) => prompts.push(input) },
      );
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const title = yield* textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "fix the login redirect loop after oauth",
        attachments: [screenshot, missing, unsupported],
        modelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/big-pickle",
        },
      });
      assert.equal(title.title, "Fix OAuth Login Redirect Loop");
      assert.deepInclude(prompts[0], {
        files: [{ uri: NodeURL.pathToFileURL(screenshotPath).href, name: "screen.png" }],
      });
    }),
  );

  // nuko: the day review reads untrusted text, so its session denies every action (no tool).
  it.effect("runs the day review in a session with no tool and a fixed title", () =>
    Effect.gen(function* () {
      const findings = {
        findings: [
          {
            kind: "provider_failure",
            severity: 3,
            machine: "home-server",
            threadId: "t1",
            evidence: "Provider session failed to open",
            suggestedAction: "Rerun the dream",
          },
        ],
      };
      const entries = OPENCODE2_TITLE_GENERATION.map((entry): ProviderReplayEntry => {
        if (!("label" in entry)) return entry;
        if (entry.label === "session.create") return toolFreeSession(entry);
        if (entry.label === "session.text.ended") {
          const frame = entry.frame as { event: { data: Record<string, unknown> } };
          return {
            ...entry,
            frame: {
              ...frame,
              event: {
                ...frame.event,
                data: { ...frame.event.data, text: JSON.stringify(findings) },
              },
            },
          } as ProviderReplayEntry;
        }
        return entry;
      });
      const server = yield* OpenCode2AdapterTestkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.5.1",
        scenario: "opencode2_day_review_tool_free",
        entries: [...entries, { type: "runtime_exit", status: "success" }],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const usage: Array<TextGenerationUsage> = [];
      const review = yield* textGeneration.generateDayReview!({
        cwd: process.cwd(),
        prompt: "Review the day.",
        onUsage: (reported) => usage.push(reported),
        modelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/big-pickle",
        },
      });
      assert.deepEqual(review, findings);
      assert.deepEqual(usage, [
        { inputTokens: 9_414, outputTokens: 11, reasoningTokens: 0, costUsd: 0 },
      ]);
    }),
  );

  // nuko: a spend limit that never hears of a failed call's cost cannot hold.
  it.effect("reports what a generation was billed for before it failed", () =>
    Effect.gen(function* () {
      const ended = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.step.ended",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const step = OPENCODE2_TITLE_GENERATION[ended] as ProviderReplayEntry & {
        readonly frame: { readonly event: { readonly data: Record<string, unknown> } };
      };
      const removed = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) =>
          "frame" in entry && (entry.frame as { readonly type?: string }).type === "session.remove",
      );
      const server = yield* OpenCode2AdapterTestkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_failed_after_a_step",
        entries: [
          ...OPENCODE2_TITLE_GENERATION.slice(0, ended).map((entry) =>
            "label" in entry && entry.label === "session.create" ? toolFreeSession(entry) : entry,
          ),
          {
            ...step,
            frame: {
              ...step.frame,
              event: { ...step.frame.event, data: { ...step.frame.event.data, cost: 0.02 } },
            },
          } as ProviderReplayEntry,
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                created: 1790753352142,
                type: "session.execution.failed",
                data: { sessionID: sessionId, error: { type: "unknown", message: "No route." } },
                durable: { aggregateID: sessionId, seq: 10, version: 1 },
              },
            },
          },
          ...OPENCODE2_TITLE_GENERATION.slice(removed),
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const usage: Array<TextGenerationUsage> = [];
      yield* textGeneration.generateDayReview!({
        cwd: process.cwd(),
        prompt: "Review the day.",
        modelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/big-pickle",
        },
        onUsage: (reported) => usage.push(reported),
      }).pipe(Effect.flip);
      assert.deepEqual(usage, [
        { inputTokens: 9_414, outputTokens: 11, reasoningTokens: 0, costUsd: 0.02 },
      ]);
    }),
  );

  // nuko: the caller's own limit interrupts the generation before OpenCode ends it.
  it.effect("reports finished steps once when the caller's limit stops the generation", () =>
    Effect.gen(function* () {
      const ended = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.step.ended",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const refused = yield* Deferred.make<void>();
      const server = yield* OpenCode2AdapterTestkit.replayServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
          version: "2.0.18",
          scenario: "opencode2_day_review_interrupted",
          entries: [
            ...OPENCODE2_TITLE_GENERATION.slice(0, ended + 1).map((entry) =>
              "label" in entry && entry.label === "session.create" ? toolFreeSession(entry) : entry,
            ),
            {
              type: "emit_inbound",
              frame: {
                type: "sdk.event",
                event: {
                  id: "evt_0f137a9ce001qLIAQz6psEXDM5",
                  created: 1790753352143,
                  type: "permission.asked",
                  data: {
                    id: "per_0f137a9ce001qLIAQz6psEXDM5",
                    sessionID: sessionId,
                    action: "shell",
                    resources: ["ls"],
                  },
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { type: "permission.reply", input: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "permission.reply", data: null },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.remove", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.remove", data: null },
            },
            { type: "runtime_exit", status: "success" },
          ],
        },
        {
          beforeResponse: (path) =>
            path.endsWith("/reply")
              ? Deferred.succeed(refused, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const usage: Array<TextGenerationUsage> = [];
      const review = yield* textGeneration.generateDayReview!({
        cwd: process.cwd(),
        prompt: "Review the day.",
        modelSelection: {
          instanceId: ProviderInstanceId.make("opencode"),
          model: "opencode/big-pickle",
        },
        responseTimeout: "2 minutes",
        onUsage: (reported) => usage.push(reported),
      }).pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(refused);
      assert.lengthOf(usage, 0);
      yield* SlowClock.adjust("2 minutes");
      yield* Fiber.join(review);
      assert.deepEqual(usage, [
        { inputTokens: 9_414, outputTokens: 11, reasoningTokens: 0, costUsd: 0 },
      ]);
    }),
  );

  it.effect("times out when the prompt request and its interrupt never answer", () =>
    Effect.gen(function* () {
      const [subscribe, connected, create, created] = OPENCODE2_TITLE_GENERATION;
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const prompted = yield* Deferred.make<void>();
      const server = yield* OpenCode2AdapterTestkit.replayServer(
        {
          provider: "opencode",
          protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
          version: "2.0.18",
          scenario: "opencode2_title_generation_stalled",
          entries: [
            subscribe!,
            connected!,
            create!,
            created!,
            {
              type: "expect_outbound",
              frame: { type: "session.prompt", input: { sessionID: sessionId, text: "<any>" } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.prompt", data: "<hang>" },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.interrupt", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.interrupt", data: "<hang>" },
            },
            {
              type: "expect_outbound",
              frame: { type: "session.remove", input: { sessionID: sessionId } },
            },
            {
              type: "emit_inbound",
              frame: { type: "sdk.response", operation: "session.remove", data: null },
            },
            { type: "runtime_exit", status: "success" },
          ],
        },
        { onPrompt: () => Deferred.doneUnsafe(prompted, Effect.void) },
      );
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const generation = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(prompted);
      yield* SlowClock.adjust("3 minutes");
      yield* SlowClock.adjust("5 seconds");
      const failure = yield* Fiber.join(generation);
      assert.equal(failure.detail, "OpenCode did not finish generating in time.");
    }),
  );

  it.effect("names the reason when OpenCode's free usage limit fails the generation", () =>
    Effect.gen(function* () {
      const started = OPENCODE2_TITLE_GENERATION.findIndex(
        (entry) => "label" in entry && entry.label === "session.execution.started",
      );
      const sessionId = "ses_f0ec85cf6ffebfalpvV2E9nocu";
      const server = yield* OpenCode2AdapterTestkit.replayServer({
        provider: "opencode",
        protocol: OpenCode2AdapterTestkit.OPENCODE2_HTTP_PROTOCOL,
        version: "2.0.18",
        scenario: "opencode2_title_generation_free_limit",
        entries: [
          ...OPENCODE2_TITLE_GENERATION.slice(0, started + 1),
          {
            type: "emit_inbound",
            frame: {
              type: "sdk.event",
              event: {
                id: "evt_0f137a9ce001qLIAQz6psEXDM4",
                created: 1790753352142,
                type: "session.execution.failed",
                data: {
                  sessionID: sessionId,
                  error: {
                    type: "provider.free-limit",
                    message:
                      "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
                    status: 429,
                  },
                },
                durable: { aggregateID: sessionId, seq: 3, version: 1 },
              },
            },
          },
          {
            type: "expect_outbound",
            frame: { type: "session.remove", input: { sessionID: sessionId } },
          },
          {
            type: "emit_inbound",
            frame: { type: "sdk.response", operation: "session.remove", data: null },
          },
          { type: "runtime_exit", status: "success" },
        ],
      });
      const textGeneration = yield* OpenCode2TextGeneration.make().pipe(
        Effect.provideService(OpenCode2Server.OpenCode2Server, server),
      );
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "fix the login redirect loop after oauth",
          modelSelection: {
            instanceId: ProviderInstanceId.make("opencode"),
            model: "opencode/big-pickle",
          },
        })
        .pipe(Effect.flip);
      assert.notEqual(failure.detail, "OpenCode could not generate the text.");
      assert.match(failure.detail, /usage limit/i);
    }),
  );
});
