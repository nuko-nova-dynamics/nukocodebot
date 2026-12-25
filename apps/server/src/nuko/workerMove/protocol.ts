import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import { Changes } from "./git.ts";

export const Manifest = Schema.Struct({
  repository: Schema.String.check(Schema.isMaxLength(1024)),
  base: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
  branch: Schema.NullOr(GitRefName),
  title: Schema.String.check(Schema.isMaxLength(500)),
  driver: ProviderDriverKind,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type Manifest = typeof Manifest.Type;

export const Payload = Schema.Struct({
  changes: Changes,
  conversation: Schema.String.check(Schema.isMaxLength(90_000)),
  omitted: Schema.Int,
  shortened: Schema.Boolean,
  masked: Schema.Boolean,
  lastTurn: Schema.Literals(["completed", "cut short", "never started"]),
});
export type Payload = typeof Payload.Type;

const MoveAddress = { threadId: ThreadId, environmentId: EnvironmentId };
export const WorkerMoveInput = Schema.Struct({
  ...MoveAddress,
  destinationEnvironmentId: EnvironmentId,
});
export type WorkerMoveInput = typeof WorkerMoveInput.Type;
export const WorkerMoveRequest = Schema.Struct({
  ...MoveAddress,
  action: Schema.optional(Schema.Literals(["move", "release"])),
  destinationEnvironmentId: Schema.optional(EnvironmentId),
});
export type WorkerMoveRequest = typeof WorkerMoveRequest.Type;

export const WorkerMoveResult = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  link: Schema.String,
  runId: Schema.optional(RunId),
  released: Schema.optional(Schema.Boolean),
});
export type WorkerMoveResult = typeof WorkerMoveResult.Type;

const base = {
  threadId: ThreadId,
  moveId: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/u)),
};
export const PeerMoveInput = Schema.Union([
  Schema.Struct({ ...base, action: Schema.Literal("inspect") }),
  Schema.Struct({ ...base, action: Schema.Literal("reserve"), manifest: Manifest }),
  Schema.Struct({ ...base, action: Schema.Literals(["release", "abort", "takeback"]) }),
  Schema.Struct({ ...base, action: Schema.Literal("activate"), start: Schema.Boolean }),
  Schema.Struct({ ...base, action: Schema.Literal("finish"), destination: WorkerMoveResult }),
  Schema.Struct({ ...base, action: Schema.Literal("preflight"), manifest: Manifest }),
  Schema.Struct({
    ...base,
    action: Schema.Literal("stage"),
    manifest: Manifest,
    projectId: ProjectId,
    payload: Payload,
    source: WorkerMoveInput,
  }),
]);
export type PeerMoveInput = typeof PeerMoveInput.Type;

export const PeerMoveResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("source"),
    manifest: Manifest,
    running: Schema.Boolean,
    recoverySupport: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({ kind: Schema.Literal("payload"), payload: Payload }),
  Schema.Struct({
    kind: Schema.Literal("destination"),
    projectId: ProjectId,
    leaseSupport: Schema.optional(Schema.Literal(true)),
    recoverySupport: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({ kind: Schema.Literal("released") }),
  Schema.Struct({ kind: Schema.Literal("ok"), runId: Schema.optional(RunId) }),
]);
export type PeerMoveResult = typeof PeerMoveResult.Type;

export const refusal = (
  message: string,
  code: OrchestratorMcpFailure["code"] = "invalid_request",
) => new OrchestratorMcpFailure({ code, message });
