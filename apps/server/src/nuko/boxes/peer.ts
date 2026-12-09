import {
  type EnvironmentId,
  nukoIsBoxSize,
  OrchestratorMcpFailure,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { redact } from "./instabox.ts";
import type { BoxDelegateInput, BoxRepository } from "./controller.ts";
import { rebuiltScope } from "./delegate.ts";
import { NUKO_PEER_BOX_ATTACH, readBoxPairingCode } from "./pairing.ts";
import { managedBoxes } from "./registry.ts";
import { type BoxRequestRow, openRequests, readRequest, updateRequest } from "./requests.ts";
import { boxRuntime, type BoxRuntime } from "./runtime.ts";
import { readSelf, writeSelf } from "./switches.ts";

/** A box request as its owner reads it. */
const PeerBoxRequest = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  boxName: Schema.String,
  size: Schema.Int,
  state: Schema.Literals(["pending", "attaching", "delegated", "handed", "failed"]),
  repository: Schema.NullOr(
    Schema.Struct({
      remoteUrl: Schema.String,
      title: Schema.String,
      branch: Schema.NullOr(Schema.String),
    }),
  ),
  environmentId: Schema.NullOr(Schema.String),
  childThreadId: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type PeerBoxRequest = typeof PeerBoxRequest.Type;

export const PeerBoxRequestsInput = Schema.Struct({
  /** Sent by the owner once, before it launches here: which box this server is. */
  identify: Schema.optional(
    Schema.Struct({
      box: Schema.String,
      depth: Schema.Int,
      switchSize: Schema.NullOr(Schema.Int),
    }),
  ),
});
export type PeerBoxRequestsInput = typeof PeerBoxRequestsInput.Type;

export const PeerBoxRequestsResult = Schema.Struct({
  /** Whether a turn runs on this box now: its owner keeps reading it every minute while one does. */
  turnRunning: Schema.Boolean,
  requests: Schema.Array(PeerBoxRequest),
});
export type PeerBoxRequestsResult = typeof PeerBoxRequestsResult.Type;

export const PeerBoxAttachInput = Schema.Struct({
  requestId: Schema.String,
  /** Why the owner could not make the box; the other fields are then absent. */
  failed: Schema.optional(Schema.String),
  boxName: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  environmentId: Schema.optional(Schema.String),
  workspaceRoot: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PeerBoxAttachInput = typeof PeerBoxAttachInput.Type;

export const PeerBoxAttachResult = Schema.Struct({ accepted: Schema.Boolean });

const linkedOnly = () => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.client?.linked === true && scope.thread === undefined;
};

const peerDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagement.ThreadManagementService,
];

export const NukoPeerBoxRequests = Tool.make("t3_peer_box_requests", {
  description: "Internal linked-server box protocol.",
  parameters: PeerBoxRequestsInput,
  success: PeerBoxRequestsResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: peerDependencies,
}).annotate(McpSchema.EnabledWhen, linkedOnly);

export const NukoPeerBoxAttach = Tool.make(NUKO_PEER_BOX_ATTACH, {
  description: "Internal linked-server box protocol.",
  parameters: PeerBoxAttachInput,
  success: PeerBoxAttachResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: peerDependencies,
}).annotate(McpSchema.EnabledWhen, linkedOnly);

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const requireRuntime = Effect.suspend(() => {
  const runtime = boxRuntime();
  return runtime === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Boxes are not available on this server.",
        }),
      )
    : Effect.succeed(runtime);
});

/**
 * Only the box's owner may read or attach: a full-access link, and once the box knows its owner,
 * that owner's environment.
 */
const requireOwner = Effect.fn("Nuko.boxRequireOwner")(function* (runtime: BoxRuntime) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const client = scope.client;
  if (client?.linked !== true || client.access !== "full-access")
    return yield* denied("Only the box's owner, over a full-access link, may do this.");
  const self = yield* readSelf(runtime.sql).pipe(Effect.orElseSucceed(() => undefined));
  if (
    self !== undefined &&
    client.peerEnvironmentId !== undefined &&
    self.owner_environment !== client.peerEnvironmentId
  )
    return yield* denied("This box belongs to another environment.");
  return { self, peer: client.peerEnvironmentId };
});

const decodeRepository = (json: string) => {
  try {
    const value = JSON.parse(json) as BoxRepository | null;
    return value !== null && typeof value.remoteUrl === "string" ? value : null;
  } catch {
    return null;
  }
};

const toPeerRequest = (row: BoxRequestRow): PeerBoxRequest => {
  const repository = decodeRepository(row.repository_json);
  return {
    id: row.id,
    threadId: row.thread_id,
    boxName: row.box_name,
    size: row.size,
    state: row.state,
    repository:
      repository === null
        ? null
        : { remoteUrl: repository.remoteUrl, title: repository.title, branch: repository.branch },
    environmentId: row.environment_id,
    childThreadId: row.child_thread_id,
    error: row.last_error,
  };
};

/** On the box: records who it is (once), and lists its open child-box requests for the owner. */
export const nukoPeerBoxRequestsHandler = McpToolAccess.writes(
  Effect.fn("Nuko.peerBoxRequests")(function* (input: PeerBoxRequestsInput) {
    const runtime = yield* requireRuntime;
    const { self, peer } = yield* requireOwner(runtime);
    const nowMs = yield* Clock.currentTimeMillis;
    if (input.identify !== undefined) {
      if (peer === undefined && self === undefined)
        return yield* denied("This link does not name its environment, so it cannot own a box.");
      yield* writeSelf(runtime.sql, {
        box_name: input.identify.box,
        owner_environment: self?.owner_environment ?? (peer as string),
        depth: input.identify.depth,
        switch_size:
          input.identify.switchSize !== null && nukoIsBoxSize(input.identify.switchSize)
            ? input.identify.switchSize
            : null,
        set_at: iso(nowMs),
      }).pipe(Effect.mapError(() => denied("Could not record the box's identity.")));
    }
    const rows = yield* openRequests(runtime.sql, iso(nowMs - 24 * 3_600_000)).pipe(
      Effect.orElseSucceed((): ReadonlyArray<BoxRequestRow> => []),
    );
    return {
      turnRunning: yield* runtime.anyTurnRunning,
      requests: rows.map(toPeerRequest),
    };
  }),
  { linkedCallers: "allowed" },
);

const decodeScope = (json: string) => {
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    return typeof value.threadId === "string" &&
      typeof value.providerInstanceId === "string" &&
      typeof value.providerSessionId === "string" &&
      typeof value.requestNamespace === "string"
      ? {
          threadId: value.threadId,
          providerInstanceId: value.providerInstanceId,
          providerSessionId: value.providerSessionId,
          requestNamespace: value.requestNamespace,
        }
      : null;
  } catch {
    return null;
  }
};

/** Links the new child box here, tells it what it is, registers its clone, and starts the task. */
export const attachChild = Effect.fn("Nuko.boxAttachChild")(function* (
  runtime: BoxRuntime,
  row: BoxRequestRow,
  input: PeerBoxAttachInput & { readonly url: string; readonly environmentId: string },
  code: string,
) {
  const failWith = Effect.fn("Nuko.boxAttachFailed")(function* (step: string, detail: string) {
    const message = `step "${step}": ${redact(detail.split(code).join("<code>"))}`;
    yield* updateRequest(runtime.sql, row.id, {
      state: "failed",
      last_error: message,
      updated_at: iso(yield* Clock.currentTimeMillis),
    });
    managedBoxes.delete(input.environmentId);
    // The owner deletes the box; its link lives here, so it goes here (a no-op when never linked).
    yield* runtime
      .unlink(input.environmentId as EnvironmentId)
      .pipe(Effect.ignoreCause({ log: false }));
    yield* runtime.wake({
      threadId: row.thread_id as ThreadId,
      key: `nuko-box:${row.id}:failed`,
      outcome: "failed",
      text: [
        `Box task failed at ${message}`,
        `The box ${row.box_name} is deleted by its owner. Nothing was delegated here instead.`,
        `Request ${row.id}. Tell the user and wait for their call; do not run it elsewhere on your own.`,
      ].join("\n"),
    });
  });
  const target = input.environmentId as EnvironmentId;
  const linked = yield* runtime
    .link({
      url: input.url,
      pairingCode: code,
      access: "full-access",
      expectedEnvironmentId: target,
      expectedLabel: row.box_name,
    })
    .pipe(Effect.result);
  if (linked._tag === "Failure") return yield* failWith("link", linked.failure.message);
  managedBoxes.set(target, input.url);
  const self = yield* readSelf(runtime.sql).pipe(Effect.orElseSucceed(() => undefined));
  // A box that does not know it is one could make boxes of its own: no task starts there until it does.
  const identified = yield* runtime
    .callAsServer(target, NukoPeerBoxRequests, {
      identify: {
        box: row.box_name,
        depth: (self?.depth ?? 1) + 1,
        // Its threads inherit the requesting thread's switch (past the depth limit it refuses boxes).
        switchSize: row.switch_size,
      },
    })
    .pipe(Effect.result);
  if (identified._tag === "Failure") return yield* failWith("identify", identified.failure.message);
  let projectId: ProjectId | undefined;
  if (input.workspaceRoot != null) {
    const project = yield* runtime
      .callAsServer(target, ProjectToolkit.tools.t3_project_create, {
        title: input.title ?? row.box_name,
        workspaceRoot: input.workspaceRoot,
      })
      .pipe(Effect.result);
    if (project._tag === "Failure") return yield* failWith("project", project.failure.message);
    projectId = project.success.id;
  }
  if (projectId === undefined)
    return yield* failWith("project", "the box has no project for the task");
  yield* updateRequest(runtime.sql, row.id, { updated_at: iso(yield* Clock.currentTimeMillis) });
  const scopeParts = decodeScope(row.scope_json);
  const scope =
    runtime.requestScopes.get(row.id) ??
    (scopeParts === null ? undefined : rebuiltScope(runtime.environmentId, scopeParts));
  if (scope === undefined) return yield* failWith("delegate", "the request lost its thread");
  const parsed = (() => {
    try {
      return JSON.parse(row.input_json) as BoxDelegateInput;
    } catch {
      return null;
    }
  })();
  if (parsed === null) return yield* failWith("delegate", "the request lost its task");
  const started = yield* runtime.deliver(
    {
      scope,
      callerThreadId: row.thread_id as ThreadId,
      size: nukoIsBoxSize(row.size) ? row.size : 4,
      repository: decodeRepository(row.repository_json) ?? {
        remoteUrl: "",
        title: row.box_name,
        branch: null,
      },
      input: parsed,
      requestId: row.id,
      switchSize: null,
    },
    { environmentId: target, projectId, boxName: row.box_name, requestId: row.id },
  );
  const now = iso(yield* Clock.currentTimeMillis);
  const current = yield* readRequest(runtime.sql, row.id);
  // Not started: the box is linked here and the thread was told to start the task on it.
  if (current?.state === "attaching")
    yield* updateRequest(runtime.sql, row.id, {
      state: started ? "delegated" : "handed",
      updated_at: now,
    });
});

/**
 * On the box: the owner made the child box this box asked for (or could not). Answers at once:
 * the owner reaches this box through its public port, which drops a quiet request at about 21 s.
 */
export const nukoPeerBoxAttachHandler = McpToolAccess.writes(
  Effect.fn("Nuko.peerBoxAttach")(function* (input: PeerBoxAttachInput) {
    const runtime = yield* requireRuntime;
    yield* requireOwner(runtime);
    const row = yield* readRequest(runtime.sql, input.requestId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (row === undefined) return yield* denied("This box has no such request.");
    const now = iso(yield* Clock.currentTimeMillis);
    if (input.failed !== undefined) {
      if (row.state === "failed" || row.state === "delegated") return { accepted: false };
      const detail = redact(input.failed);
      yield* updateRequest(runtime.sql, row.id, {
        state: "failed",
        last_error: detail,
        updated_at: now,
      }).pipe(Effect.orDie);
      yield* runtime.wake({
        threadId: row.thread_id as ThreadId,
        key: `nuko-box:${row.id}:failed`,
        outcome: "failed",
        text: [
          `Box task failed: ${detail}`,
          `Nothing was delegated here instead. Request ${row.id}. Tell the user and wait for their call; do not run it elsewhere on your own.`,
        ].join("\n"),
      });
      return { accepted: true };
    }
    if (row.state !== "pending") return { accepted: row.state !== "failed" };
    if (input.url === undefined || input.environmentId === undefined)
      return yield* denied("An attach names the box's url and environmentId.");
    const code = yield* readBoxPairingCode;
    if (code === null) return yield* denied("The attach carried no pairing code.");
    yield* updateRequest(runtime.sql, row.id, {
      state: "attaching",
      environment_id: input.environmentId,
      box_url: input.url,
      updated_at: now,
    }).pipe(Effect.orDie);
    const url = input.url;
    const environmentId = input.environmentId;
    yield* runtime.fork(
      attachChild(runtime, row, { ...input, url, environmentId }, code).pipe(
        Effect.catchCause((cause) => Effect.logWarning("Attaching a child box failed.", { cause })),
      ),
    );
    return { accepted: true };
  }),
  { linkedCallers: "allowed" },
);

/**
 * At start: an attach a restart cut short has no fiber left to finish it. It is failed, its child
 * box unlinked, and its thread told; the owner's reader then deletes the box.
 */
export const sweepInterruptedAttaches = Effect.fn("Nuko.boxSweepAttaches")(function* (
  runtime: BoxRuntime,
) {
  const rows = yield* openRequests(runtime.sql, iso(yield* Clock.currentTimeMillis)).pipe(
    Effect.orElseSucceed((): ReadonlyArray<BoxRequestRow> => []),
  );
  for (const row of rows) {
    if (row.state !== "attaching") continue;
    const detail = 'step "attach": Nuko restarted while linking the box';
    yield* updateRequest(runtime.sql, row.id, {
      state: "failed",
      last_error: detail,
      updated_at: iso(yield* Clock.currentTimeMillis),
    }).pipe(Effect.ignoreCause({ log: true }));
    if (row.environment_id !== null) {
      managedBoxes.delete(row.environment_id);
      yield* runtime
        .unlink(row.environment_id as EnvironmentId)
        .pipe(Effect.ignoreCause({ log: false }));
    }
    yield* runtime.wake({
      threadId: row.thread_id as ThreadId,
      key: `nuko-box:${row.id}:failed`,
      outcome: "failed",
      text: [
        `Box task failed at ${detail}.`,
        `The box ${row.box_name} is deleted by its owner. Nothing was delegated here instead. Request ${row.id}. Tell the user and wait for their call; do not run it elsewhere on your own.`,
      ].join("\n"),
    });
  }
});
