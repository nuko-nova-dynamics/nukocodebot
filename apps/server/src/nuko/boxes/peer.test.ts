import { EnvironmentId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { attachChild, sweepInterruptedAttaches } from "./peer.ts";
import { insertRequest, readRequest, requestStore, updateRequest } from "./requests.ts";
import type { BoxRuntime } from "./runtime.ts";
import { switchStore } from "./switches.ts";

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
