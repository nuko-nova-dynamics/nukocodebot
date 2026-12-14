import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import {
  GitHubApiNotFoundError,
  GitHubApiRateLimitError,
  GitHubApiResponseError,
} from "../server/GitHubRequestPolicy.ts";
import { makeRepositoryPushLookup } from "./repositoryPush.ts";

it.effect.each([true, false])("caches permissions.push=%s per host and repository", (push) =>
  Effect.gen(function* () {
    const paths: string[] = [];
    const lookup = yield* makeRepositoryPushLookup((input) =>
      Effect.sync(() => {
        paths.push(input.path);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ permissions: { push } }),
          truncated: false,
          invalidUtf8: false,
        };
      }),
    );
    expect(yield* lookup("GitHub.com", "Owner/Repo")).toBe(push);
    expect(yield* lookup("github.com", "owner/repo")).toBe(push);
    expect(paths).toEqual(["repos/owner/repo"]);
  }),
);

const details = { host: "github.com", operation: "repositoryPushPermission" };

it.effect.each([
  { name: "404", error: new GitHubApiNotFoundError(details), expected: false },
  { name: "403", error: new GitHubApiResponseError({ ...details, status: 403 }), expected: false },
  {
    name: "500",
    error: new GitHubApiResponseError({ ...details, status: 500 }),
    expected: undefined,
  },
  { name: "rate limit", error: new GitHubApiRateLimitError(details), expected: undefined },
])("handles $name", ({ error, expected }) =>
  Effect.gen(function* () {
    const lookup = yield* makeRepositoryPushLookup(() => Effect.fail(error));
    expect(yield* lookup("github.com", "owner/repo")).toBe(expected);
  }),
);
