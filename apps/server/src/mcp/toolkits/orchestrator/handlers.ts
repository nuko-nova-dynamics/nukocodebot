import {
  OrchestratorMcpFailure,
  type OrchestratorMcpEnvironmentLinkMachine,
} from "@t3tools/contracts/orchestratorMcp";
import {
  nukoMarkHandoff,
  nukoStampForwardedHandoffEnvironment,
} from "../../../nuko/botChat/handoff.ts"; // nuko:
import {
  nukoReconcileLinkedWorkerBundle,
  nukoReconcileLocalWorkerTaskGrant,
} from "../../../nuko/constitution/propagate.ts"; // nuko:
import {
  computeLoadPerCpu15m,
  isMachineOverloaded,
  pickWorkerMachine,
  rankWorkerMachines,
  type WorkerMachineCandidate,
} from "../../../nuko/fleetLoadPreference.ts"; // nuko:
import { nukoBoxDelegate } from "../../../nuko/boxes/delegate.ts"; // nuko:
import { isManagedBox } from "../../../nuko/boxes/registry.ts"; // nuko:
import { nukoDeliveryNote } from "../../../nuko/sendChoice.ts"; // nuko:
import { EnvironmentToolkit } from "../environment/tools.ts";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { readCaller } from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  nukoCardAfterLaunch, // nuko:
  nukoCardOnSend, // nuko:
} from "../../../nuko/jobStatus/launchCard.ts"; // nuko:
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const groupsHidden = Effect.map(
  McpInvocationContext.McpInvocationContext,
  (scope) => scope.threadGroups !== true,
);
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T) => thread;

const UNMATCHED_WAIT_CODES = {
  never_listed: "task_not_found_never_listed",
  foreground_subagent: "task_owned_by_foreground_subagent",
} as const;
const NUKO_FINISHED_WAIT_NOTE =
  "Nothing here is still running and at least one ID already finished, so no wait was registered and nothing will wake you. Read the finished output now. For other work, pass the ID of a running task."; // nuko:

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const nukoBoxed = yield* nukoBoxDelegate(scope, input); // nuko: target.box, or the instabox switch
      if (nukoBoxed !== undefined)
        return { ...nukoBoxed, ...(yield* nukoCardAfterLaunch(input, null)) }; // nuko:
      const task = yield* service.delegateTask(scope, input);
      // nuko:
      const worker =
        task.remoteChild ??
        (task.childThreadId === null ? null : { environmentId: "", threadId: task.childThreadId });
      return { ...task, ...(yield* nukoCardAfterLaunch(input, worker)) };
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.catchIf(
            (cause) => cause.unmatchedKind === "finished",
            () =>
              Effect.succeed({
                matched: [],
                unmatched: input.taskIds,
                note: NUKO_FINISHED_WAIT_NOTE,
              }),
          ), // nuko: finished work is an answer, not an error
          Effect.mapError((cause) => {
            const failure = new OrchestratorMcpFailure({
              code:
                cause.reason === "unmatched" && cause.unmatchedKind !== "foreground_subagent"
                  ? "task_not_found"
                  : cause.reason === "unmatched" ||
                      cause.reason === "unsupported" ||
                      cause.reason === "user_action_unsupported"
                    ? "invalid_request"
                    : "orchestration_error",
              message: cause.message,
            });
            // Analytics also learns why nothing matched.
            return cause.unmatchedKind === undefined || cause.unmatchedKind === "finished" // nuko: finished work is answered above
              ? failure
              : Object.defineProperty(failure, ToolFailures.FailureCode, {
                  value: UNMATCHED_WAIT_CODES[cause.unmatchedKind],
                });
          }),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ prompt, schedule, ...input }) =>
        Effect.gen(function* () {
          if (prompt === undefined || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(
      ({
        scheduledTaskId,
        prompt,
        title,
        schedule,
        enabled,
        freshSession,
        bindToCurrentThread,
        sendMode,
      }) =>
        Effect.gen(function* () {
          if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.updateScheduledTask(scope, {
            scheduledTaskId,
            prompt,
            title,
            schedule,
            enabled,
            freshSession,
            bindToCurrentThread,
            sendMode,
          });
        }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listThreads(scope, input);
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) => ({
        ...listed,
        threads: listed.threads.map((thread) => {
          const row = OrchestratorMcpService.threadListRowFor(scope, listed.projectId, thread);
          return scope.threadGroups === true ? row : withoutGroup(row);
        }),
      })),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.readThread(scope, input);
      }),
    ),
    (_input, _environmentId, read) =>
      Effect.map(groupsHidden, (hidden) =>
        hidden ? { ...read, thread: withoutGroup(read.thread) } : read,
      ),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* nukoReconcileLinkedWorkerBundle(input.threadId, input.clientRequestId); // nuko:
          yield* nukoReconcileLocalWorkerTaskGrant(input.threadId, {
            text: input.message,
            includeOwnerMessage: input.includeOwnerMessage,
          }); // nuko:
          return yield* service.sendToThread(scope, input).pipe(
            Effect.flatMap((sent) => nukoMarkHandoff(input, sent)),
            nukoCardOnSend(input.threadId, ""), // nuko:
          );
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        const next = yield* remote.followUp(scope, environmentId, input, {
          ...sent,
          happened: sent.happened ?? nukoDeliveryNote(sent.delivery, {}), // nuko: older machine
        });
        return nukoStampForwardedHandoffEnvironment(next, environmentId); // nuko:
      }).pipe(nukoCardOnSend(input.threadId, environmentId)), // nuko:
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_handoff: McpToolAccess.writesThreads(
    () => [],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const handoff = yield* ThreadHandoff.ThreadHandoff;
        // An agent only asks: the user confirms in the thread and picks the machine.
        const proposed = yield* handoff
          .propose(scope, {
            environmentId: input.environmentId,
            projectId: input.projectId,
            continuationPrompt: input.continuationPrompt,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error.reason === "not_found"
                      ? "thread_not_found"
                      : error.reason === "refused"
                        ? "invalid_request"
                        : "orchestration_error",
                  message: error.message,
                }),
            ),
          );
        return {
          state: "proposed" as const,
          environmentId: proposed.environmentId ?? null,
          label: proposed.label ?? null,
          message: `The user was asked to confirm the move${
            proposed.label === undefined ? "" : ` to ${proposed.label}`
          } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
        };
      }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const listed = yield* forwarding.links(scope);
      const probed = yield* Effect.forEach(
        listed.links,
        (link) => {
          // Never probe managed InstaBoxes: forwarding any call wakes a paused box and records it used.
          if (
            link.status !== "reachable" ||
            link.access === "read-only" ||
            isManagedBox(link.environmentId)
          ) {
            return Effect.succeed({
              link,
              machine: undefined as OrchestratorMcpEnvironmentLinkMachine | undefined,
            });
          }
          return forwarding
            .call(scope, EnvironmentToolkit.tools.t3_environment_read, link.environmentId, {
              environmentId: link.environmentId,
            })
            .pipe(
              Effect.timeoutOption("1500 millis"),
              Effect.map((response) => {
                const raw = response._tag === "Some" ? response.value.machine : undefined;
                if (raw === undefined) return { link, machine: undefined };
                const loadAverage15m = raw.loadAverage15m ?? null;
                const loadPerCpu15m =
                  raw.loadPerCpu15m ?? computeLoadPerCpu15m(loadAverage15m, raw.cpuCount);
                const summary: OrchestratorMcpEnvironmentLinkMachine = {
                  pressure: raw.pressure,
                  cpuCount: raw.cpuCount,
                  cpuUsedPercent: raw.cpuUsedPercent,
                  loadAverage15m,
                  loadPerCpu15m,
                  memoryAvailableGb: raw.memoryAvailableGb,
                  overloaded:
                    raw.overloaded ??
                    isMachineOverloaded({ ...raw, loadAverage15m, loadPerCpu15m }),
                };
                return { link, machine: summary };
              }),
              Effect.orElseSucceed(() => ({ link, machine: undefined })),
            );
        },
        { concurrency: "unbounded" },
      );

      const candidates: Array<WorkerMachineCandidate> = probed
        .filter(({ link }) => !isManagedBox(link.environmentId))
        .map(({ link, machine }) => ({
          environmentId: link.environmentId,
          label: link.label,
          reachable: link.status === "reachable",
          writable: link.access !== "read-only",
          ...(machine === undefined ? {} : { machine }),
        }));

      const localResourcesOpt = yield* Effect.serviceOption(HostResources.HostResources);
      const localEnvOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
      if (Option.isSome(localResourcesOpt) && Option.isSome(localEnvOpt)) {
        const localDescriptor = yield* localEnvOpt.value.getDescriptor.pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const localLoad = yield* Effect.all(
          [localResourcesOpt.value.read, localResourcesOpt.value.readPressure],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.timeoutOption("500 millis"),
          Effect.orElseSucceed(() => Option.none()),
        );
        if (localDescriptor !== undefined && Option.isSome(localLoad)) {
          const [snapshot, pressure] = localLoad.value;
          const loadAverage15m = snapshot.loadAverage15m ?? null;
          const loadPerCpu15m =
            snapshot.loadPerCpu15m !== undefined
              ? snapshot.loadPerCpu15m
              : computeLoadPerCpu15m(loadAverage15m, snapshot.cpuCount);
          const localSummary: OrchestratorMcpEnvironmentLinkMachine = {
            pressure: {
              memory: pressure.memory,
              cpu: pressure.cpu,
              io: pressure.io,
              disk: pressure.disk,
            },
            cpuCount: snapshot.cpuCount,
            cpuUsedPercent:
              snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
            loadAverage15m,
            loadPerCpu15m,
            memoryAvailableGb: Math.round((snapshot.availableMemoryBytes / 1e9) * 10) / 10,
            overloaded: false,
          };
          candidates.push({
            environmentId: localDescriptor.environmentId,
            label: localDescriptor.label,
            reachable: true,
            writable: true,
            machine: {
              ...localSummary,
              overloaded: isMachineOverloaded(localSummary),
            },
          });
        }
      }

      const ranked = rankWorkerMachines(candidates);
      const rankOrder = new Map(
        ranked.map((entry, index) => [entry.environmentId, index] as const),
      );
      const enrichedLinks = probed
        .map(({ link, machine }) => ({
          ...link,
          ...(machine === undefined ? {} : { machine }),
        }))
        .toSorted((left, right) => {
          const leftRank = rankOrder.get(left.environmentId) ?? Number.MAX_SAFE_INTEGER;
          const rightRank = rankOrder.get(right.environmentId) ?? Number.MAX_SAFE_INTEGER;
          if (leftRank !== rightRank) return leftRank - rightRank;
          return left.label.localeCompare(right.label);
        });
      const recommended = pickWorkerMachine(candidates);
      return {
        ...listed,
        links: enrichedLinks,
        ...(recommended === null
          ? {}
          : { recommendedWorkerEnvironmentId: recommended.environmentId }),
      };
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
