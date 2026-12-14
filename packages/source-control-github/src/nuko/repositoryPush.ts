import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import { GitHubRest } from "../server/GitHubRest.ts";

const decodePush = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ permissions: Schema.Struct({ push: Schema.Boolean }) })),
);

export const makeRepositoryPushLookup = (rest: GitHubRest["Service"]["rest"]) =>
  Cache.makeWith(
    (key: string) => {
      const [host, owner, repo, extra] = key.split("/");
      if (
        !host ||
        !owner ||
        !repo ||
        extra !== undefined ||
        [owner, repo].some((part) => /^\.+$/.test(part))
      ) {
        return Effect.undefined;
      }
      return rest({
        host,
        operation: "repositoryPushPermission",
        path: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        allowReserve: false,
        timeout: "3 seconds",
      }).pipe(
        Effect.map(({ body }) =>
          Option.map(decodePush(body), ({ permissions }) => permissions.push).pipe(
            Option.getOrUndefined,
          ),
        ),
        Effect.catch((error) =>
          Effect.succeed(
            error._tag === "GitHubApiNotFoundError" ||
              (error._tag === "GitHubApiResponseError" && error.status === 403)
              ? false
              : undefined,
          ),
        ),
      );
    },
    {
      capacity: 2048,
      timeToLive: (exit) =>
        exit._tag === "Success" && exit.value !== undefined ? "4 hours" : "30 seconds",
    },
  ).pipe(
    Effect.map(
      (cache) => (host: string, repository: string) =>
        Cache.get(cache, `${host}/${repository}`.toLowerCase()),
    ),
  );

const lookups = new WeakMap<
  PullRequestProviderApi,
  (host: string, repository: string) => Effect.Effect<boolean | undefined>
>();

export const registerRepositoryPushLookup = Effect.fn("GitHubDriver.registerRepositoryPushLookup")(
  function* (provider: PullRequestProviderApi) {
    const { rest } = yield* GitHubRest;
    const lookup = yield* makeRepositoryPushLookup(rest);
    lookups.set(provider, lookup);
  },
);

export const repositoryPushLookup = (provider: PullRequestProviderApi) => lookups.get(provider);
