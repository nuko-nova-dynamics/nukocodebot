// oxlint-disable effecttsgo/node-builtin-import -- Reads the replay fixture files straight from disk.
import * as NodeFS from "node:fs";

import { assert, describe, expect, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistryDriver } from "@t3tools/provider-acp-registry/server/driver";
import { makeAcpRegistryAdapter } from "@t3tools/provider-acp-registry/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as DocumentText from "../src/provider/DocumentText.ts";
import { parseReplayTurns, SCENARIOS, streamChunks } from "./dev-replay-agent.ts";

// The v2 scenarios exist to show subagents and background work in a dev server, which only
// the real adapter decides; this runs the agent process through it.
const layer = Layer.mergeAll(
  DocumentText.layer,
  AcpRegistryRuntimeCoordinator.layer,
  AcpRegistrySupport.layerFromHost.pipe(Layer.provide(FetchHttpClient.layer)),
).pipe(Layer.provideMerge(AdapterHarness.testLayer()));

const decodeSettings = Schema.decodeEffect(AcpRegistryDriver.configSchema);

const openReplayV2 = Effect.fn("openReplayV2")(function* (scenario: string) {
  const path = yield* Path.Path;
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "t3-dev-replay-",
  });
  const instanceId = ProviderInstanceId.make("devReplayV2");
  const settings = yield* decodeSettings({
    source: "local",
    commandPath: process.execPath,
    commandArgs: [
      yield* path.fromFileUrl(new URL("./dev-replay-agent.ts", import.meta.url)),
      "--acp-v2",
    ],
  });
  const adapter = yield* makeAcpRegistryAdapter({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings,
    environment: { T3_DEV_REPLAY_MAX_DELAY_MS: "20" },
    continuationRequests: { offer: () => Effect.void },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`thread-dev-replay-${scenario}`),
    providerSessionId: ProviderSessionId.make(`session-dev-replay-${scenario}`),
    modelSelection: { instanceId, model: scenario },
    runtimeMode: "full-access",
    cwd,
  });
  return { harness, thread: yield* harness.ensureThread() };
});

describe("dev-replay-agent --acp-v2", () => {
  it.live("shows subagents, one of them outliving the turn", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("subagents");
      assert.equal((yield* thread.turn("Split the review")).terminal.status, "completed");
      const statuses = harness.subagents().map((subagent) => subagent.status);
      assert.lengthOf(statuses, 5);
      assert.isTrue(statuses.includes("running"));
      yield* harness.awaitEventOf("subagent.updated", () =>
        harness.subagents().every((subagent) => subagent.status === "completed"),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("leaves a background shell pending after the turn until it exits", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("background-shell");
      assert.equal((yield* thread.turn("Start the dev server")).terminal.status, "completed");
      const pending = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
      );
      assert.equal(
        pending.providerThread.pendingBackgroundTasks?.[0]?.description,
        "pnpm dev --port 4173",
      );
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 0,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("dev replay agent", () => {
  it("offers a plain reply with several seconds of text-only updates and a clean turn end", () => {
    const scenarios: ReadonlyArray<{ id: string; name: string; file: string }> = SCENARIOS;
    const fixture = scenarios.find(({ id }) => id === "plain-reply");
    expect(fixture?.name).toBe("Plain reply");
    if (fixture === undefined) return;
    const recording = NodeFS.readFileSync(new URL(fixture.file, import.meta.url), "utf8");
    const turns = parseReplayTurns(recording);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(
      recording
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ).toEqual([
      expect.objectContaining({ type: "transcript_start" }),
      {
        type: "expect_outbound",
        frame: { kind: "request", method: "session/prompt", params: "<any>" },
      },
      ...turn.frames.map(({ frame, afterMs }) => ({ type: "emit_inbound", afterMs, frame })),
      {
        type: "emit_inbound",
        frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
      },
    ]);
    const chunks = turn.frames.map(({ frame, afterMs }) => {
      expect([frame.kind, frame.method]).toEqual(["notification", "session/update"]);
      const { update } = frame.params as {
        update: { sessionUpdate: string; content: { type: string; text: string } };
      };
      expect([update.sessionUpdate, update.content.type]).toEqual(["agent_message_chunk", "text"]);
      const text = update.content.text;
      expect(text.trim()).not.toBe("");
      expect(streamChunks(text)).toEqual([text]);
      return { text, afterMs };
    });
    const reply = chunks.map(({ text }) => text).join("");
    expect(reply.split("\n\n").filter((paragraph) => paragraph.trim())).toHaveLength(3);
    expect(reply).not.toContain("```");
    expect(chunks[0]?.afterMs).toBe(240);
    const afterFirst = chunks.slice(1).map(({ afterMs }) => afterMs);
    expect(afterFirst).toEqual(Array.from({ length: 24 }, () => 160));
    expect(afterFirst.reduce<number>((sum, delay) => sum + (delay ?? 0), 0)).toBe(3840);
    expect(turn.stopReason).toBe("end_turn");
  });
});
