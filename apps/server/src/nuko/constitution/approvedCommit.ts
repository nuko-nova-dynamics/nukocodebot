import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NukoGh, NukoGhError } from "../pullRequests/github.ts";
import type { PullRequestDecision } from "./pullRequestYes.ts";
import type { PullRequestId } from "./yesText.ts";

const PullRequest = Schema.Struct({
  created_at: Schema.String,
  base: Schema.Struct({ ref: Schema.String }),
  head: Schema.Struct({
    ref: Schema.String,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
});
const Pushes = Schema.Array(Schema.Struct({ after: Schema.String, timestamp: Schema.String }));
const Comparison = Schema.Struct({
  merge_base_commit: Schema.Struct({ sha: Schema.String }),
  files: Schema.Array(
    Schema.Struct({
      filename: Schema.String,
      status: Schema.String,
      sha: Schema.NullOr(Schema.String),
      previous_filename: Schema.optional(Schema.String),
      patch: Schema.optional(Schema.String),
    }),
  ),
});
type Changed = (typeof Comparison.Type)["files"][number];

const GITHUB_LISTS_AT_MOST = 300;

const read = <A>(schema: Schema.Codec<A, unknown>, path: string) =>
  Effect.flatMap(NukoGh, (gh) => gh.run(["api", path])).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
    Effect.mapError((cause) => new NukoGhError({ message: "GitHub could not be read.", cause })),
  );

const hunksWithoutPlace = (patch: string) => patch.replace(/^@@ -\S+ \+\S+ @@.*$/gmu, "@@");

const sameChange = (left: Changed, right: Changed, sameBase: boolean) =>
  left.filename === right.filename &&
  left.status === right.status &&
  left.previous_filename === right.previous_filename &&
  (left.patch !== undefined && right.patch !== undefined
    ? hunksWithoutPlace(left.patch) === hunksWithoutPlace(right.patch)
    : left.patch === right.patch &&
      left.sha !== null &&
      left.sha === right.sha &&
      (sameBase || left.status !== "modified"));

export type ApprovedCommit =
  | { readonly covered: true }
  | { readonly covered: false; readonly why: string };

const no = (why: string): ApprovedCommit => ({ covered: false, why });

export const yesCoversCommit = Effect.fn("NukoPullRequestYes.coversCommit")(function* (input: {
  readonly pullRequest: PullRequestId;
  readonly decision: PullRequestDecision;
  readonly headSha: string;
}): Effect.fn.Return<ApprovedCommit> {
  const { pullRequest, decision, headSha } = input;
  const repo = `repos/${pullRequest.repository}`;
  return yield* Effect.gen(function* () {
    const pull = yield* read(PullRequest, `${repo}/pulls/${pullRequest.number}`);
    if (decision.bareSinceMs !== undefined && Date.parse(pull.created_at) > decision.bareSinceMs)
      return no("It was opened after that question, so the number there meant something else.");
    if (decision.coversLater) return { covered: true } as const;
    if (pull.head.repo === null) return no("Its branch is gone, so the commit is unknown.");
    const branch = encodeURIComponent(`refs/heads/${pull.head.ref}`);
    const pushes = yield* read(
      Pushes,
      `repos/${pull.head.repo.full_name}/activity?ref=${branch}&per_page=100`,
    );
    const approved = pushes
      .filter(({ timestamp }) => Date.parse(timestamp) <= decision.atMs)
      .toSorted(
        (left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp),
      )[0]?.after;
    if (approved === undefined) return no("GitHub does not show which commit it was at then.");
    if (approved.toLowerCase() === headSha.toLowerCase()) return { covered: true } as const;
    const base = encodeURIComponent(pull.base.ref);
    const [then, now] = yield* Effect.forEach([approved, headSha], (sha) =>
      read(Comparison, `${repo}/compare/${base}...${sha}`),
    );
    const sameBase = then!.merge_base_commit.sha === now!.merge_base_commit.sha;
    const complete = [then!, now!].every(({ files }) => files.length < GITHUB_LISTS_AT_MOST);
    const changed = (files: ReadonlyArray<Changed>, others: ReadonlyArray<Changed>) =>
      files.filter((file) => !others.some((other) => sameChange(file, other, sameBase)));
    const different = new Set(
      [...changed(now!.files, then!.files), ...changed(then!.files, now!.files)].map(
        ({ filename }) => filename,
      ),
    );
    if (complete && different.size === 0) return { covered: true } as const;
    const files = [...different].slice(0, 5).join(", ");
    return no(
      `It was at ${approved.slice(0, 12)} then, and newer commits changed ${files || "more files than GitHub lists"}${different.size > 5 ? " and more" : ""}.`,
    );
  }).pipe(
    Effect.orElseSucceed(() =>
      no(
        `GitHub could not show which commit it was at on ${DateTime.formatIso(DateTime.makeUnsafe(decision.atMs))}. Run this check again.`,
      ),
    ),
  );
});
