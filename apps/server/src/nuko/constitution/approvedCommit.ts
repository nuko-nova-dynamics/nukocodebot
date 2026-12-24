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

interface Hunk {
  readonly at: number;
  readonly lengthBefore: number;
  readonly grows: number;
  readonly lines: string;
}
const hunksOf = (patch: string): ReadonlyArray<Hunk> | undefined => {
  const hunks: Array<Hunk> = [];
  const lines = patch.split("\n");
  while (lines.length > 0) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/u.exec(lines.shift()!);
    if (header === null) return undefined;
    const lengthBefore = Number(header[2] ?? 1);
    const lengthAfter = Number(header[3] ?? 1);
    const body: Array<string> = [];
    while (lines.length > 0 && !lines[0]!.startsWith("@@ -")) body.push(lines.shift()!);
    const starting = (...marks: ReadonlyArray<string>) =>
      body.filter((line) => marks.includes(line.charAt(0))).length;
    if (
      starting(" ", "-") !== lengthBefore ||
      starting(" ", "+") !== lengthAfter ||
      starting(" ", "-", "+", "\\") !== body.length
    )
      return undefined;
    hunks.push({
      at: Number(header[1]),
      lengthBefore,
      grows: lengthAfter - lengthBefore,
      lines: body.join("\n"),
    });
  }
  return hunks;
};

const movedBy = (hunk: Hunk, base: ReadonlyArray<Hunk>) =>
  base
    .filter(({ at, lengthBefore }) => at + lengthBefore <= hunk.at)
    .reduce((sum, { grows }) => sum + grows, 0);

const sameChange = (then: Changed, now: Changed, inBase: ReadonlyArray<Changed>): boolean => {
  if (
    then.filename !== now.filename ||
    then.status !== now.status ||
    then.previous_filename !== now.previous_filename
  )
    return false;
  const touched = inBase.filter((file) =>
    [file.filename, file.previous_filename].some(
      (name) => name !== undefined && [then.filename, then.previous_filename].includes(name),
    ),
  );
  if (touched.length === 0) return then.sha !== null && then.sha === now.sha;
  const patches = [then.patch, now.patch, touched[0]!.patch];
  if (touched.length > 1 || touched[0]!.status !== "modified" || patches.includes(undefined))
    return false;
  const [before, after, base] = patches.map((patch) => hunksOf(patch!));
  if (before === undefined || after === undefined || base === undefined) return false;
  return (
    before.length === after.length &&
    before.every(
      (hunk, index) =>
        after[index]!.lines === hunk.lines && after[index]!.at === hunk.at + movedBy(hunk, base),
    )
  );
};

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
    const [from, to] = [then!.merge_base_commit.sha, now!.merge_base_commit.sha];
    const taken =
      from === to ? undefined : yield* read(Comparison, `${repo}/compare/${from}...${to}`);
    const complete =
      (taken === undefined || taken.merge_base_commit.sha === from) &&
      [then!, now!, ...(taken === undefined ? [] : [taken])].every(
        ({ files }) => files.length < GITHUB_LISTS_AT_MOST,
      );
    const inBase = taken?.files ?? [];
    const different = new Set([
      ...then!.files
        .filter((file) => !now!.files.some((other) => sameChange(file, other, inBase)))
        .map(({ filename }) => filename),
      ...now!.files
        .filter((file) => !then!.files.some((other) => sameChange(other, file, inBase)))
        .map(({ filename }) => filename),
    ]);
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
