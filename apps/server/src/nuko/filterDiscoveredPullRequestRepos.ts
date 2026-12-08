import type {
  OrchestrationProjectShell,
  SourceControlProviderInfo,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { repositoryPushLookup } from "@t3tools/source-control-github/server/driver";
import * as Effect from "effect/Effect";
import type { PullRequestProviderRegistry } from "../pullRequest/PullRequestProviderRegistry.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export function filterDiscoveredRepositories<
  A extends Pick<OrchestrationProjectShell, "id" | "workspaceRoot" | "trackedFolders">,
>(
  projects: ReadonlyArray<A>,
  describe: (project: A) => { host: string; repository: string } | undefined,
  canPush: (host: string, repository: string) => Effect.Effect<boolean | undefined>,
  concurrency: number,
) {
  const projectIds = new Set<string>();
  const candidates = projects.map((project) => {
    // Expansion puts the workspace root first, followed by that project's tracked folders.
    const first = !projectIds.has(project.id);
    projectIds.add(project.id);
    const discovered =
      !first &&
      project.trackedFolders?.find((folder) => folder.path === project.workspaceRoot)
        ?.discovered === true;
    return { project, repository: describe(project), discovered };
  });
  const key = ({ host, repository }: { host: string; repository: string }) =>
    `${host}/${repository}`.toLowerCase();
  const explicit = new Set(
    candidates.flatMap(({ repository, discovered }) =>
      repository !== undefined && !discovered ? [key(repository)] : [],
    ),
  );
  return Effect.filter(
    candidates,
    ({ repository, discovered }) =>
      repository === undefined || !discovered || explicit.has(key(repository))
        ? Effect.succeed(true)
        : canPush(repository.host, repository.repository).pipe(
            Effect.map((push) => push !== false),
          ),
    { concurrency },
  ).pipe(Effect.map((included) => included.map(({ project }) => project)));
}

export const filterDiscoveredPullRequestRepos = Effect.fn("Nuko.filterDiscoveredPullRequestRepos")(
  function <
    Hosts extends ReadonlyMap<
      string,
      {
        readonly kind: SourceControlProviderKind;
        readonly host: string | null;
      } | null
    >,
  >(
    {
      projects,
      remoteHosts,
    }: { projects: ReadonlyArray<OrchestrationProjectShell>; remoteHosts: Hosts },
    filter: { readonly host?: string | undefined },
    registry: PullRequestProviderRegistry["Service"],
    remoteHostKey: (recognized: SourceControlProviderInfo, remoteUrl: string) => string,
    concurrency: number,
  ) {
    const isListing =
      "state" in filter ||
      ("kind" in filter && (filter.kind === "labels" || filter.kind === "authors"));
    if (!isListing) return Effect.succeed({ projects, remoteHosts });

    return registry.get("github").pipe(
      Effect.flatMap((api) => {
        const canPush = api === null ? undefined : repositoryPushLookup(api);
        if (canPush === undefined) {
          return Effect.succeed({ projects, remoteHosts });
        }

        return filterDiscoveredRepositories(
          projects,
          (project) => {
            const identity = project.repositoryIdentity;
            const repository = sourceControlDefinitions.repositorySelector(identity);
            if (!identity || repository === null) return undefined;
            const { remoteUrl } = identity.locator;
            const recognized = sourceControlDefinitions.recognizeRemote(remoteUrl);
            const remote =
              recognized === null
                ? undefined
                : remoteHosts.get(remoteHostKey(recognized, remoteUrl));
            const kind = remote?.kind ?? identity.provider;
            if (kind !== "github") return undefined;
            const host = remote?.host ?? sourceControlDefinitions.changeRequestHost(identity, kind);
            if (filter.host !== undefined && host !== filter.host.toLowerCase()) return undefined;
            return { host, repository };
          },
          canPush,
          concurrency,
        ).pipe(Effect.map((projects) => ({ projects, remoteHosts })));
      }),
    );
  },
);
