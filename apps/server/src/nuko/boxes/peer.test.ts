import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { attachChild, childBoxCall, requireBoundOwner, sweepInterruptedAttaches } from "./peer.ts";
import {
  insertRequest,
  openRequests,
  readRequest,
  requestStore,
  updateRequest,
} from "./requests.ts";
import type { BoxRuntime } from "./runtime.ts";
import { switchStore, writeSelf } from "./switches.ts";

it.effect("a child box that cannot be told it is one gets no task", () =>
  Effect.gen(function* () {
    const sql = yield* requestStore;
    yield* switchStore;
    yield* insertRequest(sql, {
      id: "box-n1",
      thread_id: "thread-on-a",
      box_name: "nuko-box-b",
      size: 4,
      input_json: '{"task":"do it"}',
      scope_json: "{}",
      repository_json: "null",
      switch_size: 4,
      created_at: "2026-12-09T21:00:00Z",
    });
    const wakes: Array<string> = [];
    const delivered: Array<string> = [];
    const unlinked: Array<string> = [];
    const runtime = {
      sql,
      environmentId: EnvironmentId.make("box-a"),
      link: () => Effect.void,
      unlink: (environmentId: string) => Effect.sync(() => void unlinked.push(environmentId)),
      callAsServer: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Tool 't3_peer_box_requests' not found",
          }),
        ),
      wake: (input: { readonly text: string }) => Effect.sync(() => void wakes.push(input.text)),
      deliver: () => Effect.sync(() => (delivered.push("x"), true)),
      requestScopes: new Map(),
    } as unknown as BoxRuntime;
    const row = yield* readRequest(sql, "box-n1");
    yield* attachChild(
      runtime,
      row!,
      {
        requestId: "box-n1",
        url: "https://b.example",
        environmentId: "env-b",
        workspaceRoot: "/w",
      },
      "pairing-code-123456",
    );
    expect(delivered).toEqual([]);
    const after = yield* readRequest(sql, "box-n1");
    assert.equal(after?.state, "failed");
    assert.include(after?.last_error ?? "", 'step "identify"');
    assert.include(wakes[0] ?? "", "identify");
    assert.notInclude(wakes[0] ?? "", "pairing-code-123456");
    // Linked before it failed: the link goes too, so no dead environment stays on this box.
    expect(unlinked).toEqual(["env-b"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a child box that never confirms its task stays linked, and its thread is told so", () =>
  Effect.gen(function* () {
    const sql = yield* requestStore;
    yield* switchStore;
    yield* insertRequest(sql, {
      id: "box-n4",
      thread_id: "thread-on-a",
      box_name: "nuko-box-e",
      size: 4,
      input_json: '{"task":"do it"}',
      scope_json:
        '{"threadId":"thread-on-a","providerInstanceId":"claude","providerSessionId":"s","requestNamespace":"s"}',
      repository_json: "null",
      switch_size: null,
      created_at: "2026-12-09T21:00:00Z",
    });
    yield* updateRequest(sql, "box-n4", { state: "attaching" });
    const wakes: Array<{ readonly text: string; readonly outcome: string }> = [];
    const unlinked: Array<string> = [];
    const runtime = {
      sql,
      environmentId: EnvironmentId.make("box-a"),
      link: () => Effect.void,
      unlink: (environmentId: string) => Effect.sync(() => void unlinked.push(environmentId)),
      callAsServer: () => Effect.succeed({ id: "project-b" }),
      wake: (input: (typeof wakes)[number]) => Effect.sync(() => void wakes.push(input)),
      deliver: () =>
        Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message: "lost" })),
      requestScopes: new Map(),
    } as unknown as BoxRuntime;
    yield* attachChild(
      runtime,
      (yield* readRequest(sql, "box-n4"))!,
      {
        requestId: "box-n4",
        url: "https://e.example",
        environmentId: "env-e",
        workspaceRoot: "/w",
      },
      "pairing-code-123456",
    );
    expect(wakes.map((wake) => wake.outcome)).toEqual(["unknown"]);
    assert.include(wakes[0]?.text ?? "", 'environmentId "env-e"');
    expect(unlinked).toEqual([]);
    assert.equal((yield* readRequest(sql, "box-n4"))?.state, "handed");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "an attach a restart cut short is failed at start, its box unlinked, its thread told",
  () =>
    Effect.gen(function* () {
      const sql = yield* requestStore;
      yield* insertRequest(sql, {
        id: "box-n2",
        thread_id: "thread-on-a",
        box_name: "nuko-box-c",
        size: 4,
        input_json: "{}",
        scope_json: "{}",
        repository_json: "null",
        switch_size: null,
        created_at: "2026-12-09T21:00:00Z",
      });
      yield* updateRequest(sql, "box-n2", {
        state: "attaching",
        environment_id: "env-c",
        box_url: "https://c.example",
        updated_at: "2026-12-09T21:01:00Z",
      });
      const wakes: Array<string> = [];
      const unlinked: Array<string> = [];
      const runtime = {
        sql,
        unlink: (environmentId: string) => Effect.sync(() => void unlinked.push(environmentId)),
        wake: (input: { readonly text: string }) => Effect.sync(() => void wakes.push(input.text)),
      } as unknown as BoxRuntime;
      yield* sweepInterruptedAttaches(runtime);
      const after = yield* readRequest(sql, "box-n2");
      assert.equal(after?.state, "failed");
      expect(unlinked).toEqual(["env-c"]);
      assert.include(wakes[0] ?? "", "restarted");
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a box reaches only the child boxes it linked for its owner, and forgets an unlinked one",
  () =>
    Effect.gen(function* () {
      const sql = yield* requestStore;
      yield* insertRequest(sql, {
        id: "box-n3",
        thread_id: "thread-on-a",
        box_name: "nuko-box-d",
        size: 4,
        input_json: "{}",
        scope_json: "{}",
        repository_json: "null",
        switch_size: null,
        created_at: "2026-12-01T21:00:00Z",
      });
      yield* updateRequest(sql, "box-n3", {
        state: "delegated",
        environment_id: "env-d",
        box_url: "https://d.example",
        updated_at: "2026-12-01T21:01:00Z",
      });
      const called: Array<string> = [];
      const unlinked: Array<string> = [];
      const runtime = {
        sql,
        isLinked: () => Effect.succeed(true),
        unlink: (environmentId: string) => Effect.sync(() => void unlinked.push(environmentId)),
        callLinked: (environmentId: string, tool: string, args: Record<string, unknown>) =>
          Effect.sync(
            () => (
              called.push(`${tool} ${environmentId} ${JSON.stringify(args)}`),
              { thread: "read" }
            ),
          ),
      } as unknown as BoxRuntime;
      // A delegated task's box stays on the owner's list past a day while it is linked here.
      expect((yield* openRequests(sql, "2026-12-09T00:00:00Z")).map((row) => row.id)).toEqual([
        "box-n3",
      ]);
      const read = yield* childBoxCall(runtime, {
        environmentId: "env-d",
        call: "t3_thread_read",
        // A read cannot name an environment the child box would forward it to.
        arguments: { threadId: "t-on-d", limit: 1, environmentId: "env-grandchild" },
      });
      expect(read.result).toEqual({ thread: "read" });
      expect(called).toEqual(['t3_thread_read env-d {"threadId":"t-on-d","limit":1}']);
      const other = yield* childBoxCall(runtime, {
        environmentId: "env-elsewhere",
        call: "unlink",
      }).pipe(Effect.flip);
      assert.equal(other.code, "capability_denied");
      expect(unlinked).toEqual([]);
      yield* childBoxCall(runtime, { environmentId: "env-d", call: "unlink" });
      expect(unlinked).toEqual(["env-d"]);
      assert.isNull((yield* readRequest(sql, "box-n3"))?.box_url ?? null);
      expect(yield* openRequests(sql, "2026-12-09T00:00:00Z")).toEqual([]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("only the environment the box recorded as its owner may reach its child boxes", () =>
  Effect.gen(function* () {
    const sql = yield* switchStore;
    const runtime = { sql } as unknown as BoxRuntime;
    const as = (peerEnvironmentId: string | undefined) =>
      requireBoundOwner(runtime).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("box-a"),
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
          requestNamespace: "peer-test",
          thread: undefined,
          client: {
            sessionId: "session-1",
            label: "peer",
            access: "full-access",
            linked: true,
            ...(peerEnvironmentId === undefined
              ? {}
              : { peerEnvironmentId: EnvironmentId.make(peerEnvironmentId) }),
          },
        }),
        Effect.flip,
        Effect.map((failure) => failure.code),
        Effect.orElseSucceed(() => "allowed"),
      );
    // Before the box knows its owner, no one may.
    assert.equal(yield* as("owner-env"), "capability_denied");
    yield* writeSelf(sql, {
      box_name: "nuko-box-a",
      owner_environment: "owner-env",
      depth: 1,
      switch_size: null,
      set_at: "2026-12-09T21:00:00Z",
    });
    assert.equal(yield* as(undefined), "capability_denied");
    assert.equal(yield* as("other-env"), "capability_denied");
    assert.equal(yield* as("owner-env"), "allowed");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
