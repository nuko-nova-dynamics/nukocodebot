import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import {
  checkSafeFilePath,
  ensureFileProbeRuntime,
  type FileProbeError,
  probeSafeFile,
} from "../fileProbe.ts";
import { resolveServerProtectedFolders } from "../fileRead/serverProtectedFolders.ts";
import {
  fetchPublicHttp,
  type SafeHttpError,
  type SafeHttpResponse,
  sanitizeEventUrl,
  validatePublicHttpUrl,
} from "../httpSafety.ts";
import {
  type NukoGhError,
  parsePullRequestUrl,
  pullRequestProgress,
  type PullRequestProgress,
} from "../pullRequests/github.ts";

const PullRequestUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(500));

/** What a check-back can wait for before its deadline. The server checks it, not a model turn. */
export const CheckBackUntil = Schema.Union([
  Schema.Struct({ type: Schema.Literal("pr_checks_done"), pr: PullRequestUrl }),
  Schema.Struct({ type: Schema.Literal("pr_merged"), pr: PullRequestUrl }),
  Schema.Struct({ type: Schema.Literal("thread_idle"), threadId: ThreadId }),
  Schema.Struct({
    type: Schema.Literal("url"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_000)),
    status: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))),
    text: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  }),
  Schema.Struct({
    type: Schema.Literal("file_exists"),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  }),
]);
export type CheckBackUntil = typeof CheckBackUntil.Type;

export interface ThreadRunState {
  readonly busy: boolean;
  /** When the thread's latest finished run ended, and how. */
  readonly lastEnded: { readonly at: string; readonly status: string } | null;
}

export class CheckBackProbeError extends Schema.TaggedError<CheckBackProbeError>()(
  "NukoCheckBackProbeError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class CheckBackProbes extends Context.Service<
  CheckBackProbes,
  {
    readonly httpGet: (url: string) => Effect.Effect<SafeHttpResponse, SafeHttpError>;
    readonly checkFilePath: (path: string) => Effect.Effect<void, FileProbeError>;
    readonly fileExists: (path: string) => Effect.Effect<boolean, FileProbeError>;
    readonly pullRequest: (url: string) => Effect.Effect<PullRequestProgress, NukoGhError>;
    readonly threadRuns: (threadId: ThreadId) => Effect.Effect<ThreadRunState, CheckBackProbeError>;
  }
>()("t3/nuko/checkBacks/until/CheckBackProbes") {}

const BUSY_RUN_STATUSES = ["preparing", "queued", "starting", "running", "waiting"] as const;

export const defaultProbesLayer = Layer.effect(
  CheckBackProbes,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const protectedFolders = Effect.promise(() => resolveServerProtectedFolders(config));
    return CheckBackProbes.of({
      httpGet: fetchPublicHttp,
      checkFilePath: Effect.fn("CheckBackProbes.checkFilePath")(function* (path: string) {
        yield* ensureFileProbeRuntime();
        yield* checkSafeFilePath(path, { extraRefusedFolders: yield* protectedFolders });
      }),
      fileExists: Effect.fn("CheckBackProbes.fileExists")(function* (path: string) {
        const probe = yield* probeSafeFile(path, { extraRefusedFolders: yield* protectedFolders });
        return probe.exists;
      }),
      pullRequest: pullRequestProgress,
      threadRuns: Effect.fn("CheckBackProbes.threadRuns")(function* (threadId: ThreadId) {
        const rows = yield* sql<{
          readonly busy: number;
          readonly ended_at: string | null;
          readonly ended_status: string | null;
        }>`
          SELECT
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status IN ${sql.in(BUSY_RUN_STATUSES)}
            ) AS busy,
            ended.completed_at AS ended_at,
            ended.status AS ended_status
          FROM (SELECT 1)
          LEFT JOIN (
            SELECT completed_at, status FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND completed_at IS NOT NULL
            ORDER BY completed_at DESC LIMIT 1
          ) AS ended
        `.pipe(
          Effect.mapError(
            (cause) => new CheckBackProbeError({ message: "Could not read thread runs.", cause }),
          ),
        );
        const row = rows[0];
        return {
          busy: row?.busy === 1,
          lastEnded:
            row?.ended_at == null
              ? null
              : { at: row.ended_at, status: row.ended_status ?? "ended" },
        };
      }),
    });
  }),
);

/** Refuses a condition the server could never check, when the check-back is scheduled. */
export const validateUntil = Effect.fn("CheckBackUntil.validate")(function* (
  until: CheckBackUntil,
  probes: CheckBackProbes["Service"],
): Effect.fn.Return<void, string> {
  switch (until.type) {
    case "pr_checks_done":
    case "pr_merged":
      if (parsePullRequestUrl(until.pr) === null) {
        return yield* Effect.fail("until.pr must look like https://github.com/owner/repo/pull/N.");
      }
      return;
    case "url": {
      const checked = validatePublicHttpUrl(until.url);
      if (typeof checked === "string") return yield* Effect.fail(checked);
      // Redirects are refused before their status can be read, so such a check could never match.
      if (
        until.status !== undefined &&
        until.status >= 300 &&
        until.status < 400 &&
        until.status !== 304
      ) {
        return yield* Effect.fail(
          "until.status cannot be a redirect (3xx); redirects are not followed.",
        );
      }
      if (until.status === 304 && until.text !== undefined) {
        return yield* Effect.fail("until.text cannot be matched on a 304, which has no body.");
      }
      return;
    }
    case "file_exists":
      return yield* probes
        .checkFilePath(until.path)
        .pipe(Effect.mapError((error) => error.message));
    case "thread_idle":
      return;
  }
});

/** How long a check that only has a cancelled result may still get a new run. */
const CANCELLED_WAIT_MS = 30 * 60_000;

/** What was observed when the condition is true, or null while it is not. */
export const evaluateUntil = Effect.fn("CheckBackUntil.evaluate")(function* (
  until: CheckBackUntil,
  createdAt: string,
  probes: CheckBackProbes["Service"],
  nowMs: number,
): Effect.fn.Return<
  string | null,
  SafeHttpError | FileProbeError | NukoGhError | CheckBackProbeError
> {
  switch (until.type) {
    case "pr_checks_done": {
      const pr = yield* probes.pullRequest(until.pr);
      if (!pr.checksDone) return null;
      if (pr.cancelledAt !== null) {
        if (nowMs - Date.parse(pr.cancelledAt) < CANCELLED_WAIT_MS) return null;
        return `The checks on ${until.pr} were cancelled, and no new run or commit came within 30 minutes.`;
      }
      return pr.checks === "SUCCESS"
        ? `Checks passed on ${until.pr}.`
        : `Checks finished on ${until.pr}, and at least one failed.`;
    }
    case "pr_merged": {
      const pr = yield* probes.pullRequest(until.pr);
      return pr.state === "MERGED" ? `${until.pr} was merged.` : null;
    }
    case "thread_idle": {
      const runs = yield* probes.threadRuns(until.threadId);
      // A run must end after scheduling, so an earlier, already finished run never counts.
      if (runs.busy || runs.lastEnded === null || runs.lastEnded.at < createdAt) return null;
      return `Thread ${until.threadId} is idle. Its last run ended (${runs.lastEnded.status}) at ${runs.lastEnded.at}.`;
    }
    case "url": {
      const res = yield* probes.httpGet(until.url);
      const statusOk =
        until.status === undefined
          ? res.status >= 200 && res.status < 300
          : res.status === until.status;
      if (!statusOk) return null;
      if (until.text !== undefined && !res.body.includes(until.text)) return null;
      return until.text === undefined
        ? `${sanitizeEventUrl(until.url)} answered HTTP ${res.status}.`
        : `${sanitizeEventUrl(until.url)} answered HTTP ${res.status} with the expected text.`;
    }
    case "file_exists":
      return (yield* probes.fileExists(until.path)) ? `File ${until.path} exists.` : null;
  }
});

/** One line naming the condition, for wakes and lists. */
export const describeUntil = (until: CheckBackUntil): string => {
  switch (until.type) {
    case "pr_checks_done":
      return `checks finish on ${until.pr}`;
    case "pr_merged":
      return `${until.pr} is merged`;
    case "thread_idle":
      return `thread ${until.threadId} finishes its run`;
    case "url": {
      const status = until.status === undefined ? "answers 2xx" : `answers HTTP ${until.status}`;
      const text = until.text === undefined ? "" : " containing the expected text";
      return `${sanitizeEventUrl(until.url)} ${status}${text}`;
    }
    case "file_exists":
      return `file ${until.path} exists`;
  }
};
