import {
  type EnvironmentId,
  type NukoBoxLaunchPending,
  type NukoBoxSize,
  OrchestratorMcpFailure,
  type PeerLinkCreateInput,
  type PeerLinkError,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as Tool from "effect/ai/Tool";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { type InstaboxClientShape, type InstaboxError, redact } from "./instabox.ts";
import { boxSpec, limitRefusal, liveBoxCount } from "./limits.ts";
import { managedBoxes } from "./registry.ts";
import { boxesIn, type BoxRow, insertBox, readBox, updateBox } from "./store.ts";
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
}

/** A provisioning step that failed, named for the caller's error. */
export class BoxStepFailed extends Schema.TaggedError<BoxStepFailed>()("NukoBoxStepFailed", {
  step: Schema.String,
  detail: Schema.String,
}) {}

const failAt = (step: string, detail: string) => Effect.fail(new BoxStepFailed({ step, detail }));

const isStepFailed = Schema.is(BoxStepFailed);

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

/** A single-quoted shell word. */
const shellWord = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Clones over `instabox ssh`, not through the published port, whose proxy drops a request that is
 * quiet for about 21 seconds (a private clone took 38). The folder is new for each request, so it
 * never meets the snapshot's own checkouts, such as ~/Projects/nuko.
 */
const cloneCommand = (remoteUrl: string, destination: string, branch: string | null) =>
  [
    "set -e",
    `mkdir -p ${shellWord(destination.slice(0, destination.lastIndexOf("/")))}`,
    `git clone --quiet ${branch === null ? "" : `--branch ${shellWord(branch)} `}-- ${shellWord(remoteUrl)} ${shellWord(destination)}`,
    "echo NUKO_CLONED",
  ].join("; ");

/** A folder name for the clone: the repository's own name. */
const cloneFolder = (remoteUrl: string) =>
  (
    remoteUrl
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .at(-1) ?? "project"
  ).replace(/[^A-Za-z0-9._-]/g, "-") || "project";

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

  /** Deletes the box and forgets its link. Reports what could not be undone. */
  const cleanUp = Effect.fn("Nuko.boxCleanUp")(function* (row: BoxRow) {
    const problems: Array<string> = [];
    if (row.environment_id !== null) {
      managedBoxes.delete(row.environment_id);
      yield* deps.links
        .unlink(row.environment_id as EnvironmentId)
        .pipe(
          Effect.catch((error) => Effect.sync(() => problems.push(`unlink: ${error.message}`))),
        );
    }
    let boxId = row.box_id;
    // A create that went through but never answered: find the box by its request, and only one
    // this server made. A failed lookup leaves the row open for the next sweep.
    if (boxId === null) {
      const found = yield* instabox.list({ "nuko-request": row.id }).pipe(
        Effect.map((boxes) =>
          boxes.find(
            (box) =>
              box.metadata["managed-by"] === "nuko" &&
              box.metadata["owner-env"] === deps.ownerEnvironmentId &&
              box.metadata["nuko-request"] === row.id,
          ),
        ),
        Effect.catch((error) =>
          Effect.sync(() => {
            problems.push(`could not look for the box ${row.box_name}: ${error.message}`);
            return undefined;
          }),
        ),
      );
      boxId = found?.id ?? null;
    }
    if (boxId !== null) {
      const id = boxId;
      yield* instabox.remove(id).pipe(
        Effect.retry({ times: 2 }),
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
  ) =>
    deps.wake({
      threadId: row.caller_thread_id as ThreadId,
      key: `nuko-box:${row.id}:failed`,
      outcome: "failed",
      text: [
        `Box launch failed at step "${step}": ${detail}`,
        problems.length === 0
          ? `The box ${row.box_name} was deleted. Nothing was launched here instead.`
          : `Cleanup left work: ${problems.join("; ")}. Nothing was launched here instead.`,
        `Request ${row.id}. Tell the user and wait for their call; do not launch it elsewhere on your own.`,
      ].join("\n"),
    });

  const fail = Effect.fn("Nuko.boxFail")(function* (id: string, step: string, detail: string) {
    yield* updateBox(sql, id, { state: "failed", step, last_error: detail });
    const row = yield* readBox(sql, id);
    if (row === undefined) return;
    const problems = yield* cleanUp(row);
    yield* wakeFailure(row, step, detail, problems);
  });

  /** Creates, boots, publishes, pairs, links, prepares the project and launches. */
  const provision = Effect.fn("Nuko.boxProvision")(function* (
    request: BoxLaunchRequest,
    row: BoxRow,
  ) {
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
          thread: row.caller_thread_id,
          "nuko-request": id,
          "expires-at": row.expires_at,
        },
      }),
    );
    yield* updateBox(sql, id, { box_id: created.id });

    if (request.size !== 4) {
      yield* setStep(id, "resize");
      yield* instaboxStep("resize", instabox.resize(created.id, boxSpec(request.size)));
    }

    yield* setStep(id, "boot");
    const boot = yield* until(
      "boot",
      BOOT_TIMEOUT_MS,
      instabox
        .ssh(created.id, "cat ~/.nuko/worker-boot.json 2>/dev/null")
        .pipe(Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? parseBoot(stdout) : null))),
      "the box did not finish booting in 10 minutes",
    );
    if (/tailscale|proxy keys|1Password/i.test(boot.notes))
      return yield* failAt("boot", `the box cannot reach the model proxy (${redact(boot.notes)})`);

    const environmentId = yield* until(
      "boot",
      ANSWER_TIMEOUT_MS,
      instabox
        .ssh(created.id, `curl -s http://127.0.0.1:${BOX_PORT}/.well-known/t3/environment`)
        .pipe(Effect.map(({ stdout }) => parseEnvironmentId(stdout))),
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

    yield* setStep(id, "link");
    // Recorded before pairing, so a restart mid-link leaves the sweep a link to remove.
    yield* updateBox(sql, id, { environment_id: environmentId });
    let linked = false;
    let lastLinkError = "";
    for (let attempt = 1; attempt <= 3 && !linked; attempt++) {
      // The code lives only here: read over ssh, never kept, never logged.
      const code = pairingCodeFrom(
        (yield* instaboxStep("link", instabox.ssh(created.id, pairCommand(deps.ownerLabel))))
          .stdout,
      );
      if (code === null) return yield* failAt("link", "the box gave no pairing code");
      const result = yield* deps.links
        .link({
          url,
          pairingCode: code,
          access: "full-access",
          expectedEnvironmentId: environmentId as EnvironmentId,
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
    managedBoxes.set(environmentId, url);
    const target = environmentId as EnvironmentId;

    let place: { readonly projectId: ProjectId } | { readonly scratch: true } = { scratch: true };
    const workspaceStrategy = request.params.workspaceStrategy;
    if (request.repository !== null) {
      yield* setStep(id, "project");
      const repository = request.repository;
      const destination = `${BOX_HOME}/work/${id}/${cloneFolder(repository.remoteUrl)}`;
      const cloned = yield* instaboxStep(
        "project",
        instabox.ssh(
          created.id,
          // A worktree request picks its own base and branch; the clone stays on the default.
          cloneCommand(
            repository.remoteUrl,
            destination,
            workspaceStrategy?.type === "worktree"
              ? null
              : workspaceStrategy?.type === "root" && workspaceStrategy.branch !== undefined
                ? workspaceStrategy.branch
                : repository.branch,
          ),
          CLONE_TIMEOUT_MS,
        ),
      );
      if (cloned.exitCode !== 0 || !cloned.stdout.includes("NUKO_CLONED"))
        return yield* failAt("project", `git clone of ${repository.remoteUrl} failed on the box`);
      const project = yield* deps
        .registerProject(target, { title: repository.title, workspaceRoot: destination })
        .pipe(
          Effect.mapError(
            (error) => new BoxStepFailed({ step: "project", detail: `register: ${error.message}` }),
          ),
        );
      place = { projectId: project.id };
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
    yield* deps.wake({
      threadId: row.caller_thread_id as ThreadId,
      key: `nuko-box:${id}:ready`,
      outcome: "completed",
      text: [
        `Box ${row.box_name} is ready and the thread is running there: ${link}`,
        `Follow it with t3_thread_read or t3_thread_wait (timeoutMs 15000 or less) using threadId "${launched.threadId}" and environmentId "${target}". Request ${id}.`,
      ].join("\n"),
    });
  });

  const runProvision = (request: BoxLaunchRequest, row: BoxRow) =>
    provision(request, row).pipe(
      Effect.catchCause((cause) =>
        // A server stopping mid-way leaves the row in `creating` for the sweep at its next start.
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.gen(function* () {
              const current = yield* readBox(sql, row.id);
              const error = Cause.squash(cause);
              const step = isStepFailed(error) ? error.step : (current?.step ?? "create");
              yield* fail(row.id, step, describe(error));
            }),
      ),
      Effect.ignoreCause({ log: true }),
    );

  const pendingOf = (row: BoxRow): NukoBoxLaunchPending => ({
    status: "provisioning",
    box: row.box_name,
    requestId: row.id,
    message:
      row.state === "creating"
        ? `Making box ${row.box_name}. This thread is woken with the new thread's link, or the error, when it is ready (about 1 to 3 minutes). Do not launch it again.`
        : row.state === "ready"
          ? `Box ${row.box_name} is ready; its thread is ${row.thread_id} on environment ${row.environment_id}.`
          : `Box ${row.box_name} ${row.state}: ${row.last_error ?? "no detail"}.`,
  });

  /**
   * Checks the limits, records the request and starts provisioning; answers at once. One request
   * at a time here, so two calls cannot both take the last slot; across devices the limit is as
   * good as instabox's listing.
   */
  const launch = Effect.fn("Nuko.boxLaunch")(function* (request: BoxLaunchRequest) {
    // A retried call answers with the first one's box instead of making another.
    const existing = yield* readBox(sql, request.requestId);
    if (existing !== undefined) return pendingOf(existing);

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
      if (row.environment_id !== null) managedBoxes.delete(row.environment_id);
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
    // A box launch from here is a first level; nested boxes come with delegation on boxes.
    const depth = 1;
    const refused = limitRefusal({
      liveBoxes: liveBoxCount(workers) + inFlight,
      depth,
      spendTodayUsd: spend,
      spendStopUsd: deps.spendStopUsd,
    });
    if (refused !== null) return yield* refusal(`No box was made. ${refused}`);

    yield* insertBox(sql, {
      id: request.requestId,
      box_name: boxName(nowMs, request.requestId),
      size: request.size,
      owner_environment: deps.ownerEnvironmentId,
      caller_thread_id: request.callerThreadId,
      parent_thread_id: null,
      depth,
      expires_at: iso(nowMs + EXPIRES_AFTER_MS),
      created_at: iso(nowMs),
    });
    const row = yield* readBox(sql, request.requestId);
    if (row === undefined) return yield* refusal("The box request could not be saved.");
    yield* deps.fork(runProvision(request, row));
    return pendingOf(row);
  }, admission.withPermits(1));

  /**
   * After a restart: a box whose provisioning a restart cut short is deleted (it may hold a
   * half-made link or a half-launched thread), and its caller is told; a failed box whose delete
   * did not go through is deleted again. Running it twice changes nothing more.
   */
  const sweep = Effect.fn("Nuko.boxSweep")(function* () {
    for (const row of yield* boxesIn(sql, "creating")) {
      const detail = "Nuko restarted while making the box";
      yield* updateBox(sql, row.id, { state: "failed", last_error: detail });
      const problems = yield* cleanUp(row);
      yield* wakeFailure(row, row.step, detail, problems);
    }
    yield* retryCleanups();
  });

  /** Deletes again the failed boxes whose cleanup did not finish; safe while launches run. */
  const retryCleanups = Effect.fn("Nuko.boxRetryCleanups")(function* () {
    for (const row of yield* boxesIn(sql, "failed")) if (row.ended_at === null) yield* cleanUp(row);
  });

  /** Marks the linked boxes as managed again after a restart, before any call reaches one. */
  const restore = Effect.fn("Nuko.boxRestore")(function* () {
    for (const row of yield* boxesIn(sql, "ready"))
      if (row.environment_id !== null && row.box_url !== null)
        managedBoxes.set(row.environment_id, row.box_url);
  });

  return { launch, sweep, retryCleanups, restore, provision: runProvision };
};

export type BoxController = ReturnType<typeof makeBoxController>;
