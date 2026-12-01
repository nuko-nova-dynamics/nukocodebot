import {
  type NukoBotProject,
  type NukoBotTools,
  type OrchestrationV2AppThread,
  type ProjectId,
  nukoIsBot,
  nukoSameProject,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";

type HomeCandidate = Pick<OrchestrationV2AppThread, "botConfig" | "lineage">;

/** The home project a Bot names, whether or not it can run there. */
const nukoHomeProjectOf = (thread: HomeCandidate | null | undefined) =>
  nukoIsBot(thread) ? thread.botConfig.homeProject : undefined;

const encodeTools = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Whether two saved tool sets are the same; absent and null both mean none. */
export const nukoSameTools = (
  left: NukoBotTools | null | undefined,
  right: NukoBotTools | null | undefined,
) => encodeTools(left ?? null) === encodeTools(right ?? null);

/** Whether `next` gives a Bot other skills, MCP servers or secret names than it has. */
const nukoBotToolsChange = (thread: HomeCandidate, next: NukoBotTools | null | undefined) =>
  next !== undefined &&
  encodeTools((nukoIsBot(thread) ? thread.botConfig.tools : undefined) ?? null) !==
    encodeTools(next ?? null);

/**
 * Whether an update moves where a Bot runs or changes its own tools, so its provider sessions
 * must start over: a session keeps the folder, MCP servers and skills it opened with.
 */
export const nukoHomeSessionsEnd = (
  thread: HomeCandidate,
  update:
    | {
        readonly homeProject?: NukoBotProject | null | undefined;
        readonly homeMoved?: true | undefined;
        readonly tools?: NukoBotTools | null | undefined;
      }
    | undefined,
) =>
  update?.homeMoved === true ||
  nukoHomeProjectChanges(thread, update?.homeProject) ||
  nukoBotToolsChange(thread, update?.tools);

/** Whether `next` points a Bot at another home. */
export const nukoHomeProjectChanges = (
  thread: HomeCandidate,
  next: NukoBotProject | null | undefined,
) => {
  if (next === undefined) return false;
  const current = nukoHomeProjectOf(thread);
  return current === undefined || next === null
    ? current !== (next ?? undefined)
    : !nukoSameProject(current, next);
};

/**
 * The project a Bot's turns run in: its home when that project is on this machine and its folder
 * is there, so a stand-in or a Bot on a machine without it keeps its scratch folder.
 */
const nukoBotHomeProjectId = Effect.fn("Nuko.botHomeProjectId")(function* (
  thread: HomeCandidate,
  here: Option.Option<ServerEnvironment.ServerEnvironment["Service"]>,
) {
  const home = nukoHomeProjectOf(thread);
  if (home === undefined) return undefined;
  if (Option.isSome(here) && home.environmentId !== (yield* here.value.getEnvironmentId))
    return undefined;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const project = yield* projects.get(home.projectId).pipe(Effect.orElseSucceed(Option.none));
  if (Option.isNone(project)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const present = yield* fileSystem.stat(project.value.workspaceRoot).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  return present ? (home.projectId as ProjectId) : undefined;
});

/** Runs a Bot with a home project in that project's folder; every other thread is unchanged. */
export const nukoLayerBotHome = Layer.effect(
  RuntimePolicy.RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicy.RuntimePolicyV2;
    const context = yield* Effect.context<ProjectStore.ProjectStoreV2 | FileSystem.FileSystem>();
    // The server provides it; optional so the many runtime test layers need not.
    const here = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("Nuko.resolveBotHome")(function* (input) {
        const projectId = yield* nukoBotHomeProjectId(input.thread, here).pipe(
          Effect.provideContext(context),
        );
        // A Bot's own folder is its scratch folder, so a home replaces it with the home's root.
        return yield* base.resolve(
          projectId === undefined
            ? input
            : { ...input, thread: { ...input.thread, projectId, worktreePath: null } },
        );
      }),
    });
  }),
);
