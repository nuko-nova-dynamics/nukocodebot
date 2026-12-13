import {
  type EnvironmentId,
  type NukoBoxLaunchPending,
  type NukoBoxSize,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type PeerLinkCreateInput,
  type PeerLinkError,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as Tool from "effect/ai/Tool";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import type {
  McpInvocationScope,
  McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { type InstaboxClientShape, type InstaboxError, redact } from "./instabox.ts";
import { type BoxShellResult, runOnBox, shellWord } from "./boxShell.ts";
import { boxSpec, limitRefusal, liveBoxCount } from "./limits.ts";
import { managedBoxes } from "./registry.ts";
import { boxesIn, type BoxKind, type BoxRow, insertBox, readBox, updateBox } from "./store.ts";
import { type BoxLifetimeRow, ensureLifetimeTables } from "./lifetimeStore.ts";
import { makeBoxSettle } from "./boxThreads.ts";
import { formatLaunchedAs } from "../constitution/preAction.ts";
import { todaySpendUsd } from "./usage.ts";

const BOX_SNAPSHOT = "nuko-worker";
/** nginx on the box puts the public host name back for Nuko on 4773 (see the fleet runbook). */
const BOX_PORT = 4774;
const AUTO_SUSPEND = "10m";
const EXPIRES_AFTER_MS = 7 * 24 * 3_600_000;
const BOOT_TIMEOUT_MS = 10 * 60_000;
const ANSWER_TIMEOUT_MS = 3 * 60_000;
const PUBLISH_TIMEOUT_MS = 4 * 60_000;
const POLL = Duration.seconds(3);
const CLONE_TIMEOUT_MS = 15 * 60_000;
/** How long a new box may take before git there can read the repository with its credential. */
const REPOSITORY_WAIT_MS = 3 * 60_000;
const REPOSITORY_PROBE_TIMEOUT_MS = 60_000;
/** Clone tries, and the pause before each try after the first. */
const CLONE_ATTEMPTS = 3;
const CLONE_BACKOFF = [Duration.seconds(10), Duration.seconds(30)] as const;
const BOX_NODE = "/data/home/.local/share/fnm/node-versions/v26.13.1/installation/bin/node";
const BOX_HOME = "/data/home";
/** The scopes the fleet script's pairing code carries: a full-access link. */
const PAIR_SCOPES =
  "orchestration:read orchestration:operate settings:write providers:manage environment:maintain preview:operate diagnostics:read terminal:read terminal:operate filesystem:read filesystem:write source-control:write access:read access:write relay:read relay:write relay:configure".split(
    " ",
  );

type Launch = typeof ProjectToolkit.tools.t3_thread_launch;
type LaunchParams = Tool.Parameters<Launch>;
/** What the box thread is launched with: the caller's request without `box` or a target. */
export type BoxLaunchParams = Omit<LaunchParams, "box" | "environmentId" | "projectId" | "scratch">;

/** The thread a box launch started there, for `notifyOnCompletion`. */
export interface BoxLaunched {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly link: string | undefined;
}

/** The repository a project launch clones onto the box, read from the caller's checkout. */
export interface BoxRepository {
  readonly remoteUrl: string;
  readonly title: string;
  /** The branch the caller's checkout tracks on `origin`, checked out in the clone. */
  readonly branch: string | null;
}

export interface BoxLaunchRequest {
  readonly scope: McpInvocationScope;
  readonly callerThreadId: ThreadId;
  readonly size: NukoBoxSize;
  /** Null for a scratch launch. */
  readonly repository: BoxRepository | null;
  readonly params: BoxLaunchParams;
  /** Stable for a retried call (from its `clientRequestId`), else fresh. */
  readonly requestId: string;
  /** The caller's instabox switch size when on: the box's threads inherit it. */
  readonly switchSize?: number | null | undefined;
  /**
   * With `notifyOnCompletion`: registers the caller's notice for when the launched thread's first
   * run ends there. Best effort; it never fails the launch.
   */
  readonly notifyWhenEnds?:
    | ((launched: BoxLaunched, environmentId: EnvironmentId) => Effect.Effect<void>)
    | undefined;
}

/** `delegate_task`'s input as a box child gets it: no `box`, no isolation (the box is one). */
export type BoxDelegateInput = Omit<OrchestratorMcpDelegateTaskInput, "isolation" | "botTools">;

/** A `delegate_task` child on its own box, asked for by a thread here. */
export interface BoxDelegateRequest {
  readonly scope: McpThreadInvocationScope;
  readonly callerThreadId: ThreadId;
  readonly size: NukoBoxSize;
  readonly repository: BoxRepository;
  readonly input: BoxDelegateInput;
  readonly requestId: string;
  readonly switchSize: number | null;
}

/** A child box for a thread on one of this server's boxes, which asked for it there. */
export interface BoxNestedRequest {
  /** The parent box's own row here. */
  readonly parent: BoxRow;
  readonly id: string;
  /** The thread on the parent box whose child it is. */
  readonly threadId: string;
  readonly boxName: string;
  readonly size: NukoBoxSize;
  readonly repository: BoxRepository | null;
}

/** Where a box child runs once its box is ready. */
export interface BoxPlace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly boxName: string;
  readonly requestId: string;
}

/** What `t3_peer_box_attach` hands the parent box: the new box, ready to link. */
export interface BoxAttachment {
  readonly requestId: string;
  readonly boxName: string;
  readonly url: string;
  readonly environmentId: string;
  /** The project's clone on the new box, or null for none. */
  readonly workspaceRoot: string | null;
  readonly title: string | null;
}

/** Everything the controller touches, so tests swap each part. */
export interface BoxControllerDeps {
  readonly sql: SqlClient.SqlClient;
  readonly instabox: InstaboxClientShape;
  readonly ownerEnvironmentId: EnvironmentId;
  /** A label for the link on the box's side, such as this device's name. */
  readonly ownerLabel: string;
  readonly links: {
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<unknown, PeerLinkError>;
    readonly unlink: (environmentId: EnvironmentId) => Effect.Effect<unknown, PeerLinkError>;
  };
  /** Forwards a T3 tool to the box, as the caller. */
  readonly forward: <T extends Tool.Any>(
    scope: McpInvocationScope,
    tool: T,
    environmentId: EnvironmentId,
    params: Tool.Parameters<T>,
  ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
  /**
   * Registers a project on the box as this server's full-access link, not as the caller: preparing
   * a box this server just made needs project rights an `auto` caller lacks.
   */
  readonly registerProject: (
    environmentId: EnvironmentId,
    project: { readonly title: string; readonly workspaceRoot: string },
  ) => Effect.Effect<{ readonly id: ProjectId }, OrchestratorMcpFailure>;
  /** The environment id that `url` answers as, or null while it does not. */
  readonly answersAs: (url: string) => Effect.Effect<string | null>;
  /** Tells the caller's thread how the launch ended. */
  readonly wake: (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly text: string;
    readonly outcome: "completed" | "failed";
  }) => Effect.Effect<void>;
  /** Runs provisioning past the call that started it. */
  readonly fork: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  readonly spendStopUsd: number;
  /** The daily stop counts every worker box in the org: the spend watcher runs here. */
  readonly orgWideSpend?: boolean;
  /**
   * Tells a box it is one (`t3_peer_box_requests`): its name, depth, owner and the switch its
   * threads inherit, so a box child asked for there waits for this server instead of being made
   * there.
   */
  readonly identify: (
    environmentId: EnvironmentId,
    self: { readonly box: string; readonly depth: number; readonly switchSize: number | null },
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  /** Starts the delegated task on its ready box and tells the caller; reports, never fails. */
  /** True when the task was recorded on the parent; false when the parent was told to start it there. */
  readonly deliver: (request: BoxDelegateRequest, place: BoxPlace) => Effect.Effect<boolean>;
  /**
   * Hands a parent box a new child box (`t3_peer_box_attach`), with the pairing code in request
   * metadata only; with `failed`, tells it the box could not be made.
   */
  readonly attach: (
    parentEnvironmentId: EnvironmentId,
    input: BoxAttachment | { readonly requestId: string; readonly failed: string },
    pairingCode: string | null,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
}

/** A provisioning step that failed, named for the caller's error. */
export class BoxStepFailed extends Schema.TaggedError<BoxStepFailed>()("NukoBoxStepFailed", {
  step: Schema.String,
  detail: Schema.String,
}) {}

const failAt = (step: string, detail: string) => Effect.fail(new BoxStepFailed({ step, detail }));

const isStepFailed = Schema.is(BoxStepFailed);

/**
 * The steps from which a thread may run on the box: a launch or delegated task whose answer was
 * lost, or a nested box its parent box may have started a task on.
 */
const WORK_STEPS = new Set(["launch", "delegate", "attach", "attached", "running"]);

/** Where a row's box is: its id, or null for none found; `problem` when the lookup failed. */
interface BoxLocation {
  readonly boxId: string | null;
  readonly problem: string | null;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const describe = (error: unknown) =>
  isStepFailed(error)
    ? error.detail
    : typeof error === "object" && error !== null && "message" in error
      ? redact(String((error as { readonly message: unknown }).message))
      : redact(String(error));

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const pad = (value: number) => String(value).padStart(2, "0");

/** `nuko-box-MMDD-HHMM-xxxx`: readable in `instabox ls`, unique by the request id. */
const boxName = (nowMs: number, requestId: string) => {
  const parts = DateTime.toParts(
    DateTime.makeZonedUnsafe(nowMs, { timeZone: DateTime.zoneMakeLocal() }),
  );
  const suffix = requestId
    .replace(/[^a-z0-9]/gi, "")
    .slice(-4)
    .toLowerCase();
  return `nuko-box-${pad(parts.month)}${pad(parts.day)}-${pad(parts.hour)}${pad(parts.minute)}-${suffix}`;
};

/** Reads `worker-boot.json` written by the box's boot unit when it finishes. */
const parseBoot = (stdout: string) => {
  try {
    const boot = JSON.parse(stdout) as { readonly status?: unknown; readonly notes?: unknown };
    return {
      status: typeof boot.status === "string" ? boot.status : "unknown",
      notes: typeof boot.notes === "string" ? boot.notes : "",
    };
  } catch {
    return null;
  }
};

const parseEnvironmentId = (stdout: string) => {
  try {
    const value = (JSON.parse(stdout) as { readonly environmentId?: unknown }).environmentId;
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
};

/** The box's pairing code, from the URL `pair` prints, or null. */
const pairingCodeFrom = (stdout: string) => {
  const line = stdout.trim();
  const at = line.lastIndexOf("#token=");
  const code = at === -1 ? "" : line.slice(at + "#token=".length).trim();
  return code.length > 10 ? code : null;
};

const pairCommand = (label: string) =>
  `cd ~/.nuko/current && ${BOX_NODE} apps/server/dist/bin.mjs pair --base-dir ${BOX_HOME}/.nuko --label ${label} --ttl 10m ${PAIR_SCOPES.map((scope) => `--scope ${scope}`).join(" ")} 2>/dev/null | sed -n 's/^Pairing URL: //p' | head -1`;

/**
 * Asks the repository for its HEAD with the box's GitHub credential: it answers only once the
 * box's Secrets reach git (the outbound proxy swaps the placeholder in GH_TOKEN for the token).
 */
const repositoryProbeCommand = (remoteUrl: string) =>
  [
    "export GIT_TERMINAL_PROMPT=0",
    `git ls-remote --quiet -- ${shellWord(remoteUrl)} HEAD > /dev/null`,
    "echo NUKO_REPOSITORY_READABLE",
  ].join(" && ");

/**
 * Clones over `instabox ssh`, not through the published port, whose proxy drops a request that is
 * quiet for about 21 seconds (a private clone took 38). The folder is new for each request and
 * each try, so it never meets the snapshot's own checkouts, such as ~/Projects/nuko, or another
 * try's clone. Git never waits on a prompt.
 */
const cloneCommand = (remoteUrl: string, destination: string, branch: string | null) =>
  [
    "set -e",
    "export GIT_TERMINAL_PROMPT=0",
    `mkdir -p ${shellWord(destination.slice(0, destination.lastIndexOf("/")))}`,
    `git clone --quiet ${branch === null ? "" : `--branch ${shellWord(branch)} `}-- ${shellWord(remoteUrl)} ${shellWord(destination)}`,
    "echo NUKO_CLONED",
  ].join("; ");

/**
 * `text` in at most about `max` characters: its start up to the exit code, when that comes early,
 * and its end, where git's error is.
 */
const shortened = (text: string, max: number) => {
  if (text.length <= max) return text;
  const code = /exit -?\d+: /.exec(text);
  const head =
    code !== null && code.index + code[0].length <= max / 2
      ? text.slice(0, code.index + code[0].length)
      : text.slice(0, 16);
  return `${head}…${text.slice(-(max - head.length - 1))}`;
};

/**
 * How a command on the box ended, for an error: its exit code and the end of its stderr. Only the
 * last 400 characters go to redact, which keeps the start of what it gets: git's error is last.
 */
const commandFailure = (result: BoxShellResult) =>
  `exit ${result.exitCode}: ${redact(result.stderr.slice(-400)) || redact(result.stdout.slice(-400)) || "no output"}`;

/**
 * A clone failure that another try cannot fix: the branch or repository is not there, the box's
 * disk is full, or the clone ran out its time. Anything else (a dropped connection, GitHub busy or
 * limiting, a credential not ready) is tried again.
 */
const cloneFailureIsFinal = (detail: string) =>
  /Remote branch .* not found|No space left on device|already exists and is not an empty|instabox timed out/i.test(
    detail,
  );

/**
 * A folder name for the clone: the repository's own name, or `project` when that name is empty or
 * would name the request's folder (`.`) or its parent (`..`).
 */
export const cloneFolder = (remoteUrl: string) => {
  const name = (
    remoteUrl
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .at(-1) ?? ""
  ).replace(/[^A-Za-z0-9._-]/g, "-");
  return name === "" || name === "." || name === ".." ? "project" : name;
};

export const makeBoxController = (deps: BoxControllerDeps) => {
  const { sql, instabox } = deps;
  const admission = Semaphore.makeUnsafe(1);

  /** Polls `attempt` every few seconds until it answers or `timeoutMs` passes. */
  const until = Effect.fn("Nuko.boxUntil")(function* <A, E>(
    step: string,
    timeoutMs: number,
    attempt: Effect.Effect<A | null, E>,
    timeoutDetail: string,
  ) {
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      const value = yield* attempt.pipe(Effect.orElseSucceed(() => null));
      if (value !== null) return value;
      if ((yield* Clock.currentTimeMillis) - started >= timeoutMs)
        return yield* failAt(step, timeoutDetail);
      yield* Effect.sleep(POLL);
    }
  });

  const instaboxStep = <A>(step: string, effect: Effect.Effect<A, InstaboxError>) =>
    effect.pipe(Effect.mapError((error) => new BoxStepFailed({ step, detail: error.message })));

  const setStep = (id: string, step: string) => updateBox(sql, id, { step });

  /**
   * The row's box: its recorded id, or, for a create that went through but never answered, the box
   * found by its request, and only one this server made. A failed lookup is a problem, which
   * leaves the row open for the next pass.
   */
  const locate = (row: BoxRow): Effect.Effect<BoxLocation> =>
    row.box_id !== null
      ? Effect.succeed({ boxId: row.box_id, problem: null })
      : instabox.list({ "nuko-request": row.id }).pipe(
          Effect.map((boxes): BoxLocation => ({
            boxId:
              boxes.find(
                (box) =>
                  box.metadata["managed-by"] === "nuko" &&
                  box.metadata["owner-env"] === deps.ownerEnvironmentId &&
                  box.metadata["nuko-request"] === row.id,
              )?.id ?? null,
            problem: null,
          })),
          Effect.catch((error) =>
            Effect.succeed({
              boxId: null,
              problem: `could not look for the box ${row.box_name}: ${error.message}`,
            }),
          ),
        );

  /** Deletes the box and forgets its link. Reports what could not be undone. */
  const cleanUp = Effect.fn("Nuko.boxCleanUp")(function* (row: BoxRow, located?: BoxLocation) {
    const problems: Array<string> = [];
    // A nested box is linked to its parent box, not to this server.
    if (row.environment_id !== null && row.kind !== "nested") {
      managedBoxes.delete(row.environment_id);
      yield* deps.links
        .unlink(row.environment_id as EnvironmentId)
        .pipe(
          Effect.catch((error) => Effect.sync(() => problems.push(`unlink: ${error.message}`))),
        );
    }
    const { boxId, problem } = located ?? (yield* locate(row));
    if (problem !== null) problems.push(problem);
    if (boxId !== null) {
      const id = boxId;
      // One try: the next pass runs the guard again before it tries once more.
      yield* instabox
        .remove(id)
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() =>
              problems.push(`the box ${row.box_name} (${id}) was not deleted: ${error.message}`),
            ),
          ),
        );
    }
    const now = iso(yield* Clock.currentTimeMillis);
    yield* updateBox(sql, row.id, {
      box_id: boxId,
      ...(problems.length === 0 ? { ended_at: now } : {}),
    });
    return problems;
  });

  const wakeFailure = (
    row: BoxRow,
    step: string,
    detail: string,
    problems: ReadonlyArray<string>,
  ) => {
    // A nested box's caller is a thread on its parent box: that box hears it and wakes it.
    if (row.kind === "nested")
      return row.parent_environment_id === null
        ? Effect.void
        : deps
            .attach(
              row.parent_environment_id as EnvironmentId,
              {
                requestId: row.id,
                failed: `step "${step}": ${detail}${problems.length === 0 ? "" : ` (cleanup left work: ${problems.join("; ")})`}`,
              },
              null,
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not tell a box its child box failed.", { cause }),
              ),
            );
    return deps.wake({
      threadId: row.caller_thread_id as ThreadId,
      key: `nuko-box:${row.id}:failed`,
      outcome: "failed",
      text: [
        `Box ${row.kind === "delegate" ? "task" : "launch"} failed at step "${step}": ${detail}`,
        problems.length === 0
          ? `The box ${row.box_name} was deleted. Nothing was ${row.kind === "delegate" ? "delegated" : "launched"} here instead.`
          : `Cleanup left work: ${problems.join("; ")}. Nothing was ${row.kind === "delegate" ? "delegated" : "launched"} here instead.`,
        `Request ${row.id}. Tell the user and wait for their call; do not run it elsewhere on your own.`,
      ].join("\n"),
    });
  };

  const settle = makeBoxSettle(instabox);

  /**
   * Deletes a failed box with `cleanUp`. A box a thread may have used (from its launch, delegate
   * or attach step) is first settled: one that holds unsaved work, runs a thread, or cannot be
   * checked is kept, its row stays open (no `ended_at`) for the next `retryCleanups`, and its
   * caller hears once, here, that it was kept and why. Answers the reason it was kept, or null.
   */
  const cleanUpUnlessUnsaved = Effect.fn("Nuko.boxCleanUpUnlessUnsaved")(function* (
    row: BoxRow,
    why: string,
  ) {
    const located = yield* locate(row);
    if (located.boxId === null || !WORK_STEPS.has(row.step))
      return { kept: null, problems: yield* cleanUp(row, located) };
    const boxId = located.boxId;
    const settled = yield* settle(row.id, boxId, false);
    // Kept and probed less than KEPT_RECHECK_MS ago: the next pass looks again.
    if (settled._tag === "later") return { kept: row.last_error ?? "kept", problems: [] };
    if (settled._tag === "remove") {
      const problems = yield* cleanUp(row, located);
      if (problems.length > 0) yield* settled.reopen;
      return { kept: null, problems };
    }
    // A box instabox no longer has holds nothing; only its own "no such box" counts.
    const gone =
      !settled.lost &&
      (yield* instabox.get(boxId).pipe(
        Effect.map((box) => box === null),
        Effect.orElseSucceed(() => false),
      ));
    if (gone) return { kept: null, problems: yield* cleanUp(row, located) };
    const told = row.last_error?.startsWith("kept: ") === true;
    yield* updateBox(sql, row.id, { box_id: boxId, last_error: `kept: ${settled.reason}` });
    // Told on this server, keyed by the request, for every kind: a nested box's parent box may
    // have started its task already, and then no longer takes a notice about it.
    if (!told)
      yield* deps.wake({
        threadId: row.caller_thread_id as ThreadId,
        key: `nuko-box:${row.id}:kept`,
        outcome: "failed",
        text: [
          `${why}. The box ${row.box_name} was kept, not deleted: ${settled.reason}. Save the work there, or delete the box by hand (instabox rm ${boxId}); Nuko deletes it once nothing runs there and nothing is unsaved.`,
          `Request ${row.id}. Tell the user and wait for their call.`,
        ].join("\n"),
      });
    return { kept: settled.reason, problems: [] };
  });

  /** Marks the request failed, deletes or keeps its box, and tells its caller. */
  const failAndCleanUp = Effect.fn("Nuko.boxFailAndCleanUp")(function* (
    row: BoxRow,
    step: string,
    detail: string,
  ) {
    yield* updateBox(sql, row.id, { state: "failed", step, last_error: detail });
    const { kept, problems } = yield* cleanUpUnlessUnsaved(
      { ...row, state: "failed", step, last_error: detail },
      `Box ${row.kind === "delegate" || row.kind === "nested" ? "task" : "launch"} failed at step "${step}": ${detail}`,
    );
    if (kept === null) yield* wakeFailure(row, step, detail, problems);
  });

  /**
   * One cleanup per box row at a time, from its fresh read through the guard, the removal and any
   * reopen: a second one waits, then reads the row as the first left it.
   */
  const rowLocks = new Map<string, Semaphore.Semaphore>();
  const oneAtATime = (id: string) => {
    let lock = rowLocks.get(id);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      rowLocks.set(id, lock);
    }
    return lock.withPermits(1);
  };

  const fail = (id: string, step: string, detail: string) =>
    oneAtATime(id)(
      Effect.gen(function* () {
        const row = yield* readBox(sql, id);
        if (row === undefined || row.state === "failed" || row.state === "deleted") return;
        yield* failAndCleanUp(row, step, detail);
      }),
    );

  /** Creates the box, sizes it, waits for its boot and publishes its Nuko. */
  const makeBox = Effect.fn("Nuko.boxMake")(function* (row: BoxRow) {
    const id = row.id;
    yield* setStep(id, "create");
    const created = yield* instaboxStep(
      "create",
      instabox.create({
        name: row.box_name,
        snapshot: BOX_SNAPSHOT,
        idempotencyKey: id,
        autoSuspend: AUTO_SUSPEND,
        metadata: {
          role: "nuko-worker",
          "managed-by": "nuko",
          "owner-env": deps.ownerEnvironmentId,
          thread: row.parent_thread_id ?? row.caller_thread_id,
          "nuko-request": id,
          "expires-at": row.expires_at,
          ...(row.parent_environment_id === null
            ? {}
            : { "parent-env": row.parent_environment_id }),
        },
      }),
    );
    yield* updateBox(sql, id, { box_id: created.id });

    if (row.size !== 4) {
      yield* setStep(id, "resize");
      yield* instaboxStep("resize", instabox.resize(created.id, boxSpec(row.size)));
    }

    yield* setStep(id, "boot");
    const boot = yield* until(
      "boot",
      BOOT_TIMEOUT_MS,
      runOnBox(instabox, created.id, "cat ~/.nuko/worker-boot.json 2>/dev/null").pipe(
        Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? parseBoot(stdout) : null)),
      ),
      "the box did not finish booting in 10 minutes",
    );
    if (/tailscale|proxy keys|1Password/i.test(boot.notes))
      return yield* failAt("boot", `the box cannot reach the model proxy (${redact(boot.notes)})`);

    const environmentId = yield* until(
      "boot",
      ANSWER_TIMEOUT_MS,
      runOnBox(
        instabox,
        created.id,
        `curl -s http://127.0.0.1:${BOX_PORT}/.well-known/t3/environment`,
      ).pipe(Effect.map(({ stdout }) => parseEnvironmentId(stdout))),
      `Nuko on the box did not answer on port ${BOX_PORT}`,
    );

    yield* setStep(id, "publish");
    const url = yield* instaboxStep("publish", instabox.publishPort(created.id, BOX_PORT, "nuko"));
    // A new published port takes a few seconds to route; link only once it answers as this box.
    yield* until(
      "publish",
      PUBLISH_TIMEOUT_MS,
      deps.answersAs(url).pipe(Effect.map((answer) => (answer === environmentId ? true : null))),
      `${url} did not answer as the box's Nuko`,
    );
    yield* updateBox(sql, id, { box_url: url });
    return { boxId: created.id, url, environmentId };
  });

  /** A pairing code from the box, read over ssh: never kept, never logged. */
  const pairingCode = Effect.fn("Nuko.boxPairingCode")(function* (boxId: string) {
    const code = pairingCodeFrom(
      (yield* instaboxStep("link", runOnBox(instabox, boxId, pairCommand(deps.ownerLabel)))).stdout,
    );
    if (code === null) return yield* failAt("link", "the box gave no pairing code");
    return code;
  });

  /** Links the box to this server with full access, three tries. */
  const linkHere = Effect.fn("Nuko.boxLink")(function* (
    row: BoxRow,
    made: { readonly boxId: string; readonly url: string; readonly environmentId: string },
  ) {
    yield* setStep(row.id, "link");
    // Recorded before pairing, so a restart mid-link leaves the sweep a link to remove.
    yield* updateBox(sql, row.id, { environment_id: made.environmentId });
    let linked = false;
    let lastLinkError = "";
    for (let attempt = 1; attempt <= 3 && !linked; attempt++) {
      const code = yield* pairingCode(made.boxId);
      const result = yield* deps.links
        .link({
          url: made.url,
          pairingCode: code,
          access: "full-access",
          expectedEnvironmentId: made.environmentId as EnvironmentId,
          expectedLabel: row.box_name,
        })
        .pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message.split(code).join("<code>"))),
        );
      if (result === null) linked = true;
      else {
        lastLinkError = redact(result);
        if (attempt < 3) yield* Effect.sleep(Duration.seconds(5));
      }
    }
    if (!linked) return yield* failAt("link", `linking failed three times (${lastLinkError})`);
    managedBoxes.set(made.environmentId, made.url);
    return made.environmentId as EnvironmentId;
  });

  /** Tells the box it is one. A box on an older Nuko lacks the tool: its own children fail there. */
  const identify = (row: BoxRow, target: EnvironmentId, switchSize: number | null) =>
    deps.identify(target, { box: row.box_name, depth: row.depth, switchSize }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A Nuko box could not be told it is one.", {
          box: row.box_name,
          cause,
        }),
      ),
    );

  /** How a command on the box ended when it did not print `marker`, or null when it did. */
  const missedMarker = (result: Result.Result<BoxShellResult, InstaboxError>, marker: string) =>
    result._tag === "Failure"
      ? result.failure.message
      : result.success.exitCode === 0 && result.success.stdout.includes(marker)
        ? null
        : commandFailure(result.success);

  /**
   * Waits until git on the box can read the repository with the box's credential, so a clone never
   * starts before it can sign in. Polls with a growing pause; no probe or pause runs past
   * REPOSITORY_WAIT_MS. Answers null when it can, else the last probe's failure.
   */
  const awaitRepository = Effect.fn("Nuko.boxAwaitRepository")(function* (
    boxId: string,
    remoteUrl: string,
  ) {
    const deadline = (yield* Clock.currentTimeMillis) + REPOSITORY_WAIT_MS;
    // The URL ends the clone's error, so this stays short enough to keep the exit code.
    const gaveUp = (failure: string) =>
      `could not read the repository with the box's GitHub credential in ${REPOSITORY_WAIT_MS / 60_000} minutes (${failure})`;
    let pause = 2_000;
    let failure = "no answer";
    for (;;) {
      const left = deadline - (yield* Clock.currentTimeMillis);
      if (left <= 0) return gaveUp(failure);
      const probed = yield* runOnBox(
        instabox,
        boxId,
        repositoryProbeCommand(remoteUrl),
        Math.min(REPOSITORY_PROBE_TIMEOUT_MS, left),
      ).pipe(Effect.result);
      const missed = missedMarker(probed, "NUKO_REPOSITORY_READABLE");
      if (missed === null) return null;
      failure = missed;
      const remaining = deadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) return gaveUp(failure);
      yield* Effect.logWarning("A new box cannot read the repository yet; waiting.", {
        boxId,
        failure,
      });
      yield* Effect.sleep(Duration.millis(Math.min(pause, remaining)));
      pause = Math.min(pause * 2, 30_000);
    }
  });

  /**
   * Clones with up to CLONE_ATTEMPTS tries, each after the credential wait and into a folder of
   * its own that no other try's folder contains (a cut-off try may still run). The error puts the
   * last try first and shortens each try, so a nested box's 400-character wake keeps all of them.
   */
  const cloneOnBox = Effect.fn("Nuko.boxClone")(function* (
    row: BoxRow,
    boxId: string,
    repository: BoxRepository,
    branch: string | null,
  ) {
    yield* setStep(row.id, "project");
    const folder = cloneFolder(repository.remoteUrl);
    const failures: Array<string> = [];
    const failed = (last: string) =>
      failAt(
        "project",
        [
          `git clone failed on the box: ${shortened(last, 220)}`,
          ...(failures.length === 0 ? [] : [`earlier: ${failures.toReversed().join("; ")}`]),
          `(${repository.remoteUrl})`,
        ].join(". "),
      );
    for (let attempt = 1; ; attempt++) {
      const destination =
        attempt === 1
          ? `${BOX_HOME}/work/${row.id}/${folder}`
          : `${BOX_HOME}/work/${row.id}-try-${attempt}/${folder}`;
      const unreadable = yield* awaitRepository(boxId, repository.remoteUrl);
      if (unreadable !== null) return yield* failed(`try ${attempt}: ${unreadable}`);
      const cloned = yield* runOnBox(
        instabox,
        boxId,
        cloneCommand(repository.remoteUrl, destination, branch),
        CLONE_TIMEOUT_MS,
      ).pipe(Effect.result);
      const failure = missedMarker(cloned, "NUKO_CLONED");
      if (failure === null) return destination;
      const pause = CLONE_BACKOFF[attempt - 1];
      if (cloneFailureIsFinal(failure) || attempt >= CLONE_ATTEMPTS || pause === undefined)
        return yield* failed(`try ${attempt}: ${failure}`);
      failures.push(`try ${attempt}: ${shortened(failure, 45)}`);
      yield* Effect.logWarning("A box clone failed; trying again.", {
        box: row.box_name,
        attempt,
        failure,
      });
      yield* Effect.sleep(pause);
    }
  });

  /** Clones the repository on the box and registers it there as a project. */
  const prepareProject = Effect.fn("Nuko.boxPrepareProject")(function* (
    row: BoxRow,
    boxId: string,
    target: EnvironmentId,
    repository: BoxRepository,
    branch: string | null,
  ) {
    const destination = yield* cloneOnBox(row, boxId, repository, branch);
    const project = yield* deps
      .registerProject(target, { title: repository.title, workspaceRoot: destination })
      .pipe(
        Effect.mapError(
          (error) => new BoxStepFailed({ step: "project", detail: `register: ${error.message}` }),
        ),
      );
    return project.id;
  });

  /** Creates, boots, publishes, pairs, links, prepares the project and launches. */
  const provision = Effect.fn("Nuko.boxProvision")(function* (
    request: BoxLaunchRequest,
    row: BoxRow,
  ) {
    const id = row.id;
    const made = yield* makeBox(row);
    const target = yield* linkHere(row, made);
    yield* identify(row, target, request.switchSize ?? null);

    let place: { readonly projectId: ProjectId } | { readonly scratch: true } = { scratch: true };
    const workspaceStrategy = request.params.workspaceStrategy;
    if (request.repository !== null) {
      // A worktree request picks its own base and branch; the clone stays on the default.
      const projectId = yield* prepareProject(
        row,
        made.boxId,
        target,
        request.repository,
        workspaceStrategy?.type === "worktree"
          ? null
          : workspaceStrategy?.type === "root" && workspaceStrategy.branch !== undefined
            ? workspaceStrategy.branch
            : request.repository.branch,
      );
      place = { projectId };
    }

    yield* setStep(id, "launch");
    const launched = yield* deps
      .forward(request.scope, ProjectToolkit.tools.t3_thread_launch, target, {
        ...request.params,
        ...place,
        ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        // One launch there for this request, however often it is retried.
        clientRequestId: `nuko-box:${id}`,
      })
      .pipe(
        Effect.mapError((error) => new BoxStepFailed({ step: "launch", detail: error.message })),
      );
    if (!("threadId" in launched))
      return yield* failAt("launch", "the box answered with a box of its own");

    const now = iso(yield* Clock.currentTimeMillis);
    yield* updateBox(sql, id, {
      state: "ready",
      step: "running",
      thread_id: launched.threadId,
      ready_at: now,
    });
    const link = launched.link ?? `threadId "${launched.threadId}" with environmentId "${target}"`;
    const launchedAs =
      launched.launchedAs ??
      formatLaunchedAs(
        launched.modelSelection.instanceId,
        launched.modelSelection.model,
        launched.executedModel ?? null,
      );
    yield* deps.wake({
      threadId: row.caller_thread_id as ThreadId,
      key: `nuko-box:${id}:ready`,
      outcome: "completed",
      text: [
        `Box ${row.box_name} is ready and the thread is running there: ${link}`,
        `Launched as: ${launchedAs}`,
        `Follow it with t3_thread_read or t3_thread_wait (timeoutMs 15000 or less) using threadId "${launched.threadId}" and environmentId "${target}". Request ${id}.`,
      ].join("\n"),
    });
    if (request.notifyWhenEnds !== undefined && launched.runId !== null)
      yield* request.notifyWhenEnds(
        {
          threadId: launched.threadId,
          projectId: launched.projectId,
          runId: launched.runId,
          link: launched.link,
        },
        target,
      );
  });

  /** Makes and links the box, clones the parent's repository there, then starts the task. */
  const provisionDelegate = Effect.fn("Nuko.boxProvisionDelegate")(function* (
    request: BoxDelegateRequest,
    row: BoxRow,
  ) {
    const made = yield* makeBox(row);
    const target = yield* linkHere(row, made);
    yield* identify(row, target, request.switchSize);
    const projectId = yield* prepareProject(
      row,
      made.boxId,
      target,
      request.repository,
      request.repository.branch,
    );
    // Still `creating` while the task starts: a restart meanwhile leaves the start sweep to delete
    // the box and tell the caller, instead of a ready box whose task never starts.
    yield* setStep(row.id, "delegate");
    yield* deps.deliver(request, {
      environmentId: target,
      projectId,
      boxName: row.box_name,
      requestId: row.id,
    });
    yield* updateBox(sql, row.id, {
      state: "ready",
      step: "running",
      ready_at: iso(yield* Clock.currentTimeMillis),
    });
  });

  /**
   * Makes a box for a thread on one of this server's boxes and hands it to that box, which links it
   * and starts the task there. This server does not link it; the code goes in request metadata.
   */
  const provisionNested = Effect.fn("Nuko.boxProvisionNested")(function* (
    request: BoxNestedRequest,
    row: BoxRow,
  ) {
    const made = yield* makeBox(row);
    yield* updateBox(sql, row.id, { environment_id: made.environmentId });
    const destination =
      request.repository === null
        ? null
        : yield* cloneOnBox(row, made.boxId, request.repository, request.repository.branch);
    yield* setStep(row.id, "attach");
    const parentEnvironment = request.parent.environment_id as EnvironmentId;
    const code = yield* pairingCode(made.boxId);
    yield* deps
      .attach(
        parentEnvironment,
        {
          requestId: row.id,
          boxName: row.box_name,
          url: made.url,
          environmentId: made.environmentId,
          workspaceRoot: destination,
          title: request.repository?.title ?? null,
        },
        code,
      )
      .pipe(
        Effect.mapError(
          (error) =>
            new BoxStepFailed({
              step: "attach",
              detail: error.message.split(code).join("<code>"),
            }),
        ),
      );
    yield* updateBox(sql, row.id, {
      state: "ready",
      step: "attached",
      ready_at: iso(yield* Clock.currentTimeMillis),
    });
  });

  const failOnError = (row: BoxRow) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      // A server stopping mid-way leaves the row in `creating` for the sweep at its next start.
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.gen(function* () {
            const current = yield* readBox(sql, row.id);
            const error = Cause.squash(cause);
            const step = isStepFailed(error) ? error.step : (current?.step ?? "create");
            yield* fail(row.id, step, describe(error));
          }),
    );

  const runProvision = (request: BoxLaunchRequest, row: BoxRow) =>
    provision(request, row).pipe(failOnError(row), Effect.ignoreCause({ log: true }));

  const pendingOf = (row: BoxRow): NukoBoxLaunchPending => ({
    status: "provisioning",
    box: row.box_name,
    requestId: row.id,
    message:
      row.state === "creating"
        ? row.kind === "delegate"
          ? `Making box ${row.box_name}. This thread is woken when the task starts there (about 1 to 3 minutes), and again when it finishes. Do not delegate it again.`
          : `Making box ${row.box_name}. This thread is woken with the new thread's link, or the error, when it is ready (about 1 to 3 minutes). Do not launch it again.`
        : row.state === "ready"
          ? `Box ${row.box_name} is ready on environment ${row.environment_id}.`
          : `Box ${row.box_name} ${row.state}: ${row.last_error ?? "no detail"}.`,
  });

  /**
   * Checks the limits and records the request. One request at a time here, so two calls cannot
   * both take the last slot; across devices the limit is as good as instabox's listing. A retried
   * request answers with its first row.
   */
  const admit = Effect.fn("Nuko.boxAdmit")(function* (input: {
    readonly requestId: string;
    readonly size: NukoBoxSize;
    readonly callerThreadId: string;
    readonly kind: BoxKind;
    readonly parentThreadId: string | null;
    readonly parentEnvironmentId: string | null;
    readonly depth: number;
    readonly boxName?: string | undefined;
    readonly switchSize?: number | null | undefined;
  }) {
    const existing = yield* readBox(sql, input.requestId);
    if (existing !== undefined) return { row: existing, fresh: false } as const;

    const nowMs = yield* Clock.currentTimeMillis;
    // Read before the listing: a ready row missing from it is gone, and a creating row missing
    // from it is still being made (even if it is ready by the time the listing answers).
    const readyBefore = yield* boxesIn(sql, "ready");
    // A failed request whose box is not confirmed gone still holds its slot.
    const creatingBefore = [
      ...(yield* boxesIn(sql, "creating")),
      ...(yield* boxesIn(sql, "failed")).filter((row) => row.ended_at === null),
    ];
    const workers = yield* instabox
      .list({ role: "nuko-worker" })
      .pipe(
        Effect.mapError((error) =>
          refusal(`Could not count the org's worker boxes, so no box was made: ${error.message}`),
        ),
      );
    const listed = new Set(
      workers
        .filter((box) => box.state !== "deleting" && box.state !== "deleted")
        .map((box) => box.id),
    );
    const listedRequests = new Set(
      workers.flatMap((box) =>
        box.state !== "deleting" &&
        box.state !== "deleted" &&
        box.metadata["owner-env"] === deps.ownerEnvironmentId &&
        box.metadata["nuko-request"] !== undefined
          ? [box.metadata["nuko-request"]]
          : [],
      ),
    );
    // A ready box someone deleted by hand stops costing from now on.
    for (const row of readyBefore) {
      if (row.box_id === null || listed.has(row.box_id)) continue;
      if (row.environment_id !== null && row.kind !== "nested")
        managedBoxes.delete(row.environment_id);
      yield* updateBox(sql, row.id, { state: "deleted", ended_at: iso(nowMs) });
    }
    // Creates still in flight take a slot until instabox lists their box.
    // A create keeps its slot until its box is confirmed gone (ended_at), even after it failed.
    const notGone = new Set<string>();
    for (const row of creatingBefore) {
      const now = yield* readBox(sql, row.id);
      if (now !== undefined && now.ended_at === null && now.state !== "deleted")
        notGone.add(row.id);
    }
    const inFlight = creatingBefore.filter(
      (row) =>
        notGone.has(row.id) &&
        !listedRequests.has(row.id) &&
        (row.box_id === null || !listed.has(row.box_id)),
    ).length;
    const spend = yield* todaySpendUsd(sql, nowMs, deps.orgWideSpend === true);
    const refused = limitRefusal({
      liveBoxes: liveBoxCount(workers) + inFlight,
      depth: input.depth,
      spendTodayUsd: spend,
      spendStopUsd: deps.spendStopUsd,
    });
    if (refused !== null) return yield* refusal(`No box was made. ${refused}`);

    yield* insertBox(sql, {
      id: input.requestId,
      box_name: input.boxName ?? boxName(nowMs, input.requestId),
      size: input.size,
      owner_environment: deps.ownerEnvironmentId,
      caller_thread_id: input.callerThreadId,
      kind: input.kind,
      parent_thread_id: input.parentThreadId,
      parent_environment_id: input.parentEnvironmentId,
      depth: input.depth,
      switch_size: input.switchSize ?? null,
      expires_at: iso(nowMs + EXPIRES_AFTER_MS),
      created_at: iso(nowMs),
    });
    const row = yield* readBox(sql, input.requestId);
    if (row === undefined) return yield* refusal("The box request could not be saved.");
    return { row, fresh: true } as const;
  }, admission.withPermits(1));

  /** `t3_thread_launch` with `box`: answers at once and provisions in the background. */
  const launch = Effect.fn("Nuko.boxLaunch")(function* (request: BoxLaunchRequest) {
    const { row, fresh } = yield* admit({
      requestId: request.requestId,
      size: request.size,
      callerThreadId: request.callerThreadId,
      kind: "launch",
      parentThreadId: null,
      parentEnvironmentId: null,
      // A box launch from here is a first level.
      depth: 1,
      switchSize: request.switchSize,
    });
    if (fresh) yield* deps.fork(runProvision(request, row));
    return pendingOf(row);
  });

  /** `delegate_task` with `box`: answers at once; the task starts once its box is ready. */
  const delegate = Effect.fn("Nuko.boxDelegate")(function* (request: BoxDelegateRequest) {
    const { row, fresh } = yield* admit({
      requestId: request.requestId,
      size: request.size,
      callerThreadId: request.callerThreadId,
      kind: "delegate",
      parentThreadId: request.callerThreadId,
      parentEnvironmentId: null,
      depth: 1,
      switchSize: request.switchSize,
    });
    if (fresh)
      yield* deps.fork(
        provisionDelegate(request, row).pipe(failOnError(row), Effect.ignoreCause({ log: true })),
      );
    return pendingOf(row);
  });

  /**
   * A child box asked for on one of this server's boxes. Refused requests (limits) are reported
   * to that box; nothing is made for them.
   */
  const nested = Effect.fn("Nuko.boxNested")(function* (request: BoxNestedRequest) {
    const admitted = yield* admit({
      requestId: request.id,
      size: request.size,
      callerThreadId: request.parent.caller_thread_id,
      kind: "nested",
      parentThreadId: request.threadId,
      parentEnvironmentId: request.parent.environment_id,
      depth: request.parent.depth + 1,
      boxName: request.boxName,
    }).pipe(
      Effect.catchTags({
        OrchestratorMcpFailure: (error) =>
          request.parent.environment_id === null
            ? Effect.void
            : deps
                .attach(
                  request.parent.environment_id as EnvironmentId,
                  { requestId: request.id, failed: error.message },
                  null,
                )
                .pipe(Effect.ignoreCause({ log: true })),
      }),
    );
    if (admitted === undefined || !admitted.fresh) return;
    yield* deps.fork(
      provisionNested(request, admitted.row).pipe(
        failOnError(admitted.row),
        Effect.ignoreCause({ log: true }),
      ),
    );
  });

  /** A nested box whose parent box reported that its task could not start: delete it. */
  const failNested = Effect.fn("Nuko.boxFailNested")(function* (id: string, detail: string) {
    const row = yield* readBox(sql, id);
    if (row === undefined || row.kind !== "nested") return;
    if (row.state === "failed" || row.state === "deleted") return;
    yield* fail(id, row.state === "ready" ? "delegate" : row.step, detail);
  });

  /**
   * A nested box whose parent box is gone: delete it (its link went with the parent box), unless
   * it holds work a delete would lose; then it is kept and its caller told, once.
   */
  const retireNested = (id: string) => oneAtATime(id)(retireNestedNow(id));

  const retireNestedNow = Effect.fn("Nuko.boxRetireNested")(function* (id: string) {
    const row = yield* readBox(sql, id);
    if (row?.kind !== "nested" || row.state !== "ready" || row.box_id === null) return;
    yield* ensureLifetimeTables(sql);
    const life = (yield* sql<BoxLifetimeRow>`
      SELECT * FROM nuko_box_lifetime WHERE box_row_id = ${id}
    `)[0];
    // The owner said keep it, or it waits for his answer: the fallback never removes it.
    if (life !== undefined && (life.kept_by_owner === 1 || life.held_reason !== null)) return;
    // The guarded delete stopped after it closed the box (its checkpoint): from here the box
    // stays closed and is never opened again. It may have restarted since, which opens it, so it
    // is closed first and every check runs again before removal.
    const checkpointed = life?.delete_reason != null;
    // A box kept for its work is checked again at every pass, and goes once the work is saved.
    const settled = yield* settle(row.id, row.box_id, checkpointed);
    if (settled._tag === "later") return;
    if (settled._tag === "keep") {
      if (!settled.lost) return;
      const told = row.last_error?.startsWith("kept: ") === true;
      yield* updateBox(sql, id, { last_error: `kept: ${settled.reason}` });
      if (!told)
        yield* deps.wake({
          threadId: row.caller_thread_id as ThreadId,
          key: `nuko-box:${id}:kept`,
          outcome: "completed",
          text: `Box ${row.box_name} (a child of a box that is gone) was kept: ${settled.reason}. Tell the user; Nuko deletes it once the work is saved, or delete it by hand (instabox rm ${row.box_id}).`,
        });
      return;
    }
    const problems = yield* cleanUp(row);
    if (problems.length === 0) yield* updateBox(sql, id, { state: "deleted" });
    else {
      yield* settled.reopen;
      yield* Effect.logWarning("A nested box could not be deleted yet.", { id, problems });
    }
  });

  /** Tells the parent box again that its child box failed, when it did not hear it the first time. */
  const retellNested = Effect.fn("Nuko.boxRetellNested")(function* (id: string) {
    const row = yield* readBox(sql, id);
    if (row?.kind !== "nested" || row.state !== "failed" || row.parent_environment_id === null)
      return;
    yield* deps
      .attach(
        row.parent_environment_id as EnvironmentId,
        { requestId: row.id, failed: `step "${row.step}": ${row.last_error ?? "no detail"}` },
        null,
      )
      .pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * After a restart: a box whose provisioning a restart cut short is deleted, unless it may hold
   * unsaved work, and its caller is told; a failed box whose delete did not go through is deleted
   * again. Running it twice changes nothing more.
   */
  const sweep = Effect.fn("Nuko.boxSweep")(function* () {
    for (const listed of yield* boxesIn(sql, "creating"))
      yield* oneAtATime(listed.id)(
        Effect.gen(function* () {
          const row = yield* readBox(sql, listed.id);
          if (row?.state === "creating")
            yield* failAndCleanUp(row, row.step, "Nuko restarted while making the box");
        }),
      );
    yield* retryCleanups();
  });

  /**
   * Deletes again the failed boxes whose cleanup did not finish, and the kept ones whose work is
   * now saved; safe while launches run.
   */
  const retryCleanups = Effect.fn("Nuko.boxRetryCleanups")(function* () {
    for (const listed of yield* boxesIn(sql, "failed"))
      if (listed.ended_at === null)
        yield* oneAtATime(listed.id)(
          Effect.gen(function* () {
            const row = yield* readBox(sql, listed.id);
            if (row?.state !== "failed" || row.ended_at !== null) return;
            yield* cleanUpUnlessUnsaved(
              row,
              `Box request ${row.id} failed: ${row.last_error ?? "no detail"}`,
            );
          }),
        );
  });

  /** Marks the linked boxes as managed again after a restart, before any call reaches one. */
  const restore = Effect.fn("Nuko.boxRestore")(function* () {
    for (const row of yield* boxesIn(sql, "ready"))
      if (row.environment_id !== null && row.box_url !== null && row.kind !== "nested")
        managedBoxes.set(row.environment_id, row.box_url);
  });

  return {
    launch,
    delegate,
    nested,
    failNested,
    retellNested,
    retireNested,
    sweep,
    retryCleanups,
    restore,
    provision: runProvision,
  };
};

export type BoxController = ReturnType<typeof makeBoxController>;
