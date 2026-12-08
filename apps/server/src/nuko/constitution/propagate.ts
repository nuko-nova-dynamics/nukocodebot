// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses randomUUID for forwarded launch dedupe IDs.
import * as NodeCrypto from "node:crypto";

import {
  type EnvironmentId,
  type NukoBotCandidate,
  nukoIsBot,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import {
  isPeerLineageTool,
  type LineageBundlePayload,
  PEER_BUNDLE_MAX_AGE_MS,
  PEER_RULE_BUNDLE_HEADER,
  signPeerLineageBundleHeader,
  type VerifiedPeerLineageBundle,
  verifyPeerLineageBundleHeader,
} from "./lineage.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./store.ts";

type LaunchCaller =
  | (NukoBotCandidate<object> & {
      readonly id: ThreadId;
      readonly title?: string | undefined;
    })
  | undefined;

export interface PeerLaunchBindingExpectation {
  readonly tool: "t3_thread_launch" | "delegate_task";
  readonly clientRequestId?: string | undefined;
}

const orchestrationError = (message: string) => () =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

/** A verified bundle from a linked peer, when this request carries one. */
const linkedPeerBundle = Effect.gen(function* () {
  const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
  return Option.isSome(scope) && scope.value.client?.linked === true
    ? scope.value.client.nukoRuleBundle
    : undefined;
});

/** A forwarded launch or send that carries a rule bundle needs a request id to bind it to. */
export const nukoEnsureForwardedRequestId = (
  existing: unknown,
  hasBundle: boolean,
): string | undefined => {
  if (typeof existing === "string" && existing.trim() !== "") return existing;
  return hasBundle ? `nuko-peer:${NodeCrypto.randomUUID()}` : undefined;
};

/**
 * Stores a server-signed rule bundle for a launched worker: from a Bot (hop 1), a worker (hop 2+),
 * or a verified full-access peer. A launch that fails before it commits removes the bundle; one
 * that fails after (for example, while replying) keeps it.
 */
export const nukoPropagateRuleBundleAroundLaunch =
  <E2, R2>(
    caller: LaunchCaller,
    workerThreadId: ThreadId,
    replaying: boolean,
    acceptedMeanwhile: Effect.Effect<boolean, E2, R2>,
    options?: {
      readonly store?: ConstitutionStore | undefined;
      readonly launchBinding?: PeerLaunchBindingExpectation | undefined;
    },
  ) =>
  <A, E, R>(
    launch: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | E2 | OrchestratorMcpFailure, R | R2> =>
    Effect.gen(function* () {
      const store = options?.store ?? activeConstitutionStore();
      const alreadyAccepted = replaying || (yield* acceptedMeanwhile);
      if (alreadyAccepted && store.getVerifiedThreadBundle(workerThreadId) !== null) {
        return yield* launch;
      }
      let peer: VerifiedPeerLineageBundle | undefined;
      const expected = options?.launchBinding;
      const candidate = caller === undefined ? yield* linkedPeerBundle : undefined;
      if (
        candidate !== undefined &&
        expected !== undefined &&
        candidate.binding.tool === expected.tool &&
        candidate.binding.clientRequestId !== "" &&
        candidate.binding.clientRequestId === expected.clientRequestId
      ) {
        const claimed = yield* store
          .claimPeerBundleSignature(
            candidate.signature,
            workerThreadId,
            candidate.binding.issuedAtMs + PEER_BUNDLE_MAX_AGE_MS,
          )
          .pipe(Effect.mapError(orchestrationError("Could not record the peer rule bundle.")));
        if (claimed) peer = candidate;
      }
      const issued = yield* store
        .issueChildBundle({
          childThreadId: workerThreadId,
          parentThreadId: caller?.id,
          parentIsBot: nukoIsBot(caller, true),
          parentName: caller?.title,
          incomingPeerBundle: peer?.payload,
          incomingPeerIssuedAtMs: peer?.binding.issuedAtMs,
        })
        .pipe(
          Effect.mapError(
            orchestrationError("Could not persist the worker's inherited rule bundle."),
          ),
        );
      if (issued === null || alreadyAccepted) return yield* launch;
      return yield* launch.pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : acceptedMeanwhile.pipe(
                Effect.orElseSucceed(() => true),
                Effect.flatMap((committed) =>
                  committed ? Effect.void : Effect.ignore(store.deleteThreadBundle(workerThreadId)),
                ),
              ),
        ),
      );
    }).pipe(Effect.withSpan("Nuko.propagateRuleBundleAroundLaunch"));

/** Updates a linked worker's bundle when its origin Bot sends it a follow-up turn. */
export const nukoReconcileLinkedWorkerBundle = Effect.fn(
  "NukoConstitution.reconcileLinkedWorkerBundle",
)(function* (
  workerThreadId: ThreadId,
  clientRequestId: string | undefined,
  store: ConstitutionStore = activeConstitutionStore(),
) {
  const peer = yield* linkedPeerBundle;
  if (
    peer === undefined ||
    peer.binding.tool !== "t3_thread_send" ||
    peer.binding.clientRequestId === "" ||
    peer.binding.clientRequestId !== clientRequestId
  ) {
    return;
  }
  const claimed = yield* store
    .claimPeerBundleSignature(
      peer.signature,
      workerThreadId,
      peer.binding.issuedAtMs + PEER_BUNDLE_MAX_AGE_MS,
    )
    .pipe(Effect.orElseSucceed(() => false));
  if (!claimed) return;
  yield* Effect.ignore(
    store.reconcilePeerThreadBundle(workerThreadId, peer.payload, peer.binding.issuedAtMs),
  );
});

export interface ForwardedLineageBundle {
  readonly payload: LineageBundlePayload;
  /** Capture time, so a snapshot signed late still sorts before a newer one. */
  readonly capturedAtMs: number;
}

/** Captures the caller's bundle for a linked launch or send. */
export const nukoForwardRuleBundlePayload = Effect.fn("NukoConstitution.forwardRuleBundlePayload")(
  function* (
    caller: LaunchCaller,
    toolName: string,
    store: ConstitutionStore = activeConstitutionStore(),
  ): Effect.fn.Return<ForwardedLineageBundle | undefined> {
    if (caller === undefined || !isPeerLineageTool(toolName)) return undefined;
    const payload = store.buildForwardedBundlePayload({
      callerThreadId: caller.id,
      callerIsBot: nukoIsBot(caller, true),
      callerName: caller.title ?? caller.id,
    });
    if (payload === null) return undefined;
    return {
      payload,
      capturedAtMs: store.nextSnapshotIssuedAtMs(yield* Clock.currentTimeMillis),
    };
  },
);

/** Signs `x-nuko-rule-bundle` only on full-access links, bound to the sender and request. */
export const nukoPeerRuleBundleHeader = Effect.fn("NukoConstitution.peerRuleBundleHeader")(
  function* (
    bundle: ForwardedLineageBundle | undefined,
    access: string,
    context: {
      readonly bearerToken: string;
      readonly senderEnvironmentId: EnvironmentId;
      readonly senderThreadId: ThreadId;
      readonly tool: string;
      readonly clientRequestId?: string | undefined;
    },
  ) {
    if (bundle === undefined || access !== "full-access" || !isPeerLineageTool(context.tool)) {
      return {};
    }
    const clientRequestId = context.clientRequestId?.trim() ?? "";
    if (clientRequestId === "") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Forwarded rule bundle requires a non-empty clientRequestId.",
      });
    }
    const encoded = signPeerLineageBundleHeader(
      bundle.payload,
      {
        senderEnvironmentId: context.senderEnvironmentId,
        senderThreadId: context.senderThreadId,
        tool: context.tool,
        clientRequestId,
        issuedAtMs: bundle.capturedAtMs,
      },
      context.bearerToken,
    );
    if (encoded === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Inherited rule bundle could not be encoded for the linked call.",
      });
    }
    return { [PEER_RULE_BUNDLE_HEADER]: encoded };
  },
);

/** Verifies `x-nuko-rule-bundle` only on an authenticated full-access link. */
export const nukoReadPeerRuleBundleHeader = (
  headers: Readonly<Record<string, string | undefined>>,
  access: string,
  peerEnvironmentId: EnvironmentId | undefined,
  senderThreadId: ThreadId,
  bearerToken: string,
  nowMs: number,
): VerifiedPeerLineageBundle | undefined =>
  access !== "full-access" || peerEnvironmentId === undefined
    ? undefined
    : verifyPeerLineageBundleHeader(headers[PEER_RULE_BUNDLE_HEADER], {
        bearerToken,
        senderEnvironmentId: peerEnvironmentId,
        senderThreadId,
        nowMs,
      });
