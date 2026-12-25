import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  ServerSelfUpdateError,
  type ServerConfigStreamEvent,
  type ServerLifecycleStreamEvent,
  type ServerSelfUpdateOutcome,
} from "@t3tools/contracts/server";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";

const commitPattern = /^[0-9a-f]{40}$/;
// An app's own package version, such as 0.1.21 or 0.1.22-nightly.3, means "this server's newest".
const packageVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const requestPattern = /^nuko-[a-f0-9-]{36}$/;
const resultSchema = Schema.Struct({
  status: Schema.Literals(["ok", "failed", "skipped"]),
  commit: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  at: Schema.optionalKey(Schema.String),
});
function activeRecord(id: string, targetVersion: string, startedAt: number) {
  return JSON.stringify({ id, targetVersion, startedAt });
}
const repositorySchema = Schema.Struct({ repo: Schema.String });

export function nukoUpdateOutcome(
  id: string,
  targetVersion: string,
  commit: string,
  result: typeof resultSchema.Type,
  startedAt?: number,
): ServerSelfUpdateOutcome | undefined {
  // A server that started after the job began replaced the build that job installed.
  const replacedLater =
    startedAt !== undefined &&
    result.at !== undefined &&
    Option.match(DateTime.make(result.at), {
      onNone: () => false,
      onSome: (at) => startedAt > DateTime.toEpochMillis(at),
    });
  const committed =
    result.status === "ok" &&
    result.commit === targetVersion &&
    (commit === targetVersion || replacedLater);
  if (result.status === "ok" && result.commit === targetVersion && !committed) return undefined;
  return {
    id,
    fromVersion: commit,
    targetVersion,
    status: committed
      ? ("committed" as const)
      : result.status === "skipped"
        ? ("skipped" as const)
        : ("failed" as const),
    ...(committed
      ? {}
      : {
          reason:
            [result.status === "skipped" ? "Update skipped" : result.step, result.reason]
              .filter(Boolean)
              .join(". ") || "Nuko main changed during the update. Check for updates again.",
        }),
  };
}

export type NukoStartPlan =
  | { readonly kind: "current" }
  | { readonly kind: "start"; readonly commit: string }
  | { readonly kind: "unreachable" }
  | { readonly kind: "refuse" };

/** `tipAfter` is the tip this request's refresh confirmed, undefined when GitHub could not be
 * reached; a cached tip alone never starts an update. A package version means "the newest". */
export function planNukoStart(
  requested: string,
  installed: string,
  tipBefore: string | undefined,
  tipAfter: string | undefined,
): NukoStartPlan {
  const commit = commitPattern.test(requested);
  if (!commit && !packageVersionPattern.test(requested)) return { kind: "refuse" };
  if (tipAfter === undefined) return { kind: "unreachable" };
  if (commit && requested !== tipBefore && requested !== tipAfter) return { kind: "refuse" };
  return tipAfter === installed ? { kind: "current" } : { kind: "start", commit: tipAfter };
}

export const makeNukoServerUpdate = Effect.fn("NukoServerUpdate.make")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const env = yield* HostProcess.Environment;
  const executable = yield* HostProcess.ExecutablePath;
  const sandbox = env.NUKO_UPDATE_SANDBOX === baseDir;
  const startedAt = yield* Clock.currentTimeMillis;
  const pointer = path.join(baseDir, "current");
  const installed = yield* (
    platform === "win32"
      ? fs.readFileString(pointer).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String))),
          Effect.flatMap((directory) => fs.realPath(directory)),
        )
      : fs.realPath(pointer)
  ).pipe(
    Effect.map((current) => path.relative(current, workingDirectory) === ""),
    Effect.orElseSucceed(() => false),
  );
  if ((!installed && !sandbox) || !["linux", "darwin", "win32"].includes(platform)) return null;

  const runGit = (args: ReadonlyArray<string>, directory: string) =>
    runner
      .run({
        command: "git",
        args,
        cwd: directory,
        timeout: "10 seconds",
        env: { GIT_TERMINAL_PROMPT: "0" },
      })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );
  const cwd = sandbox
    ? yield* runGit(["rev-parse", "--show-toplevel"], workingDirectory)
    : workingDirectory;
  if (!cwd) return null;
  const commit = yield* runGit(["rev-parse", "HEAD"], cwd);
  if (!commitPattern.test(commit)) return null;

  const decodeRepo = Schema.decodeUnknownEffect(Schema.fromJsonString(repositorySchema));
  const repo = sandbox
    ? env.NUKO_UPDATE_SANDBOX_REPO
    : yield* fs.readFileString(path.join(baseDir, "maintenance/config.json")).pipe(
        Effect.flatMap(decodeRepo),
        Effect.map((config) => config.repo),
        Effect.orElseSucceed(() => undefined),
      );
  if (!repo) return null;

  let tip: string | undefined;
  const refresh = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const remote = yield* runGit(["remote", "get-url", "origin"], repo);
      if (
        !sandbox &&
        // The public repository, or the private one it was published from until the fleet switches.
        !/^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)nuko-nova-dynamics\/nuko(codebot)?(\.git)?$/.test(
          remote,
        )
      ) {
        return undefined;
      }
      const ref = yield* runGit(["ls-remote", "--exit-code", "origin", "refs/heads/main"], repo);
      const tip = ref.split("\t")[0];
      return tip !== undefined && commitPattern.test(tip) ? tip : undefined;
    }),
    "30 seconds",
  );
  const refreshTip = refresh.pipe(
    Effect.tap((latest) =>
      Effect.sync(() => {
        if (latest !== undefined) tip = latest;
      }),
    ),
  );
  yield* refreshTip.pipe(Effect.repeat(Schedule.spaced("5 minutes")), Effect.forkScoped);
  const latest = Effect.sync(() => tip);

  // Builds installed by an older updater may still have its launcher on disk.
  const refreshInstalledScripts = Effect.gen(function* () {
    const launcher = platform === "win32" ? "windows-launch.ps1" : "update.sh";
    const source = yield* fs.readFileString(path.join(cwd, "scripts", "nuko", launcher));
    const installedLauncher = yield* fs
      .readFileString(path.join(baseDir, "maintenance", launcher))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (installedLauncher === source) return;

    const refreshed = yield* runner.run({
      command: executable,
      args: [
        "--input-type=module",
        "--eval",
        'import { refreshMaintenance } from "./scripts/nuko/maintenance.ts"; refreshMaintenance(...process.argv.slice(1));',
        "--",
        baseDir,
        cwd,
        repo,
      ],
      cwd,
      timeout: "15 seconds",
    });
    if (refreshed.code !== 0) {
      return yield* new ServerSelfUpdateError({
        reason: "Could not refresh the installed Nuko maintenance scripts.",
      });
    }
  });

  const outcome = (
    id: string,
    targetVersion: string,
  ): Effect.Effect<ServerSelfUpdateOutcome | undefined> =>
    !requestPattern.test(id) || !commitPattern.test(targetVersion)
      ? Effect.undefined
      : fs.readFileString(path.join(baseDir, "update", `${id}.json`)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(resultSchema))),
          Effect.map((result) => nukoUpdateOutcome(id, targetVersion, commit, result, startedAt)),
          Effect.orElseSucceed(() => undefined),
        );

  const step = (id: string) =>
    !requestPattern.test(id)
      ? Effect.undefined
      : fs.readFileString(path.join(baseDir, "update", `${id}.progress.json`)).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.fromJsonString(Schema.Struct({ step: Schema.String })),
            ),
          ),
          Effect.map((progress) => progress.step),
          Effect.orElseSucceed(() => undefined),
        );

  const folder = path.join(baseDir, "update");
  const mailbox = path.join(folder, "request");
  const marker = path.join(folder, "active.json");
  const uid = yield* HostProcess.UserId;
  const readActive = fs.readFileString(marker).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.fromJsonString(
          Schema.Struct({
            id: Schema.String,
            targetVersion: Schema.String,
            startedAt: Schema.Number,
          }),
        ),
      ),
    ),
    Effect.flatMap((active) =>
      fs
        .exists(path.join(folder, `${active.id}.json`))
        .pipe(Effect.map((finished) => (finished ? undefined : active))),
    ),
    Effect.flatMap((active) =>
      active === undefined
        ? Effect.undefined
        : Effect.gen(function* () {
            const detail = yield* step(active.id);
            const now = yield* Clock.currentTimeMillis;
            return {
              ...active,
              ...(detail === undefined ? {} : { step: detail }),
              ...(now - active.startedAt >= 10 * 60_000 ? { stillRunning: true } : {}),
            };
          }),
    ),
    Effect.orElseSucceed(() => undefined),
  );

  // A launcher that died with its job (a reboot, a killed task) leaves its claim behind.
  const recoverAbandonedClaims = fs.readDirectory(folder).pipe(
    Effect.flatMap((names) =>
      Effect.forEach(
        names.flatMap((name) => {
          const pid = /^claim-(\d+)$/.exec(name)?.[1];
          return pid !== undefined && !isProcessAlive(Number(pid)) ? [path.join(folder, name)] : [];
        }),
        (claim) =>
          Effect.gen(function* () {
            const id = (yield* fs.readFileString(claim)).split("\n")[0] ?? "";
            const result = path.join(folder, `${id}.json`);
            if (requestPattern.test(id) && !(yield* fs.exists(result))) {
              yield* fs.writeFileString(
                result,
                '{"status":"failed","commit":null,"step":null,"reason":"The Nuko maintenance job stopped before recording a result. Check the service log."}',
                { mode: 0o600 },
              );
            }
            yield* fs.remove(claim, { force: true });
          }).pipe(Effect.ignore),
        { discard: true },
      ),
    ),
    Effect.ignore,
  );
  yield* recoverAbandonedClaims;

  const names = (file: string, id: string) =>
    fs.readFileString(file).pipe(
      Effect.map((text) => text.split(/\r?\n/)[0] === id),
      Effect.orElseSucceed(() => false),
    );
  const claimed = (id: string) =>
    fs.readDirectory(folder).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.filter((name) => /^claim-\d+$/.test(name)),
          (name) => names(path.join(folder, name), id),
        ),
      ),
      Effect.map((held) => held.includes(true)),
      Effect.orElseSucceed(() => false),
    );
  const recoverLostRequest = Effect.gen(function* () {
    const active = yield* readActive;
    if (active === undefined) return;
    const waiting = names(mailbox, active.id);
    if ((yield* waiting) || (yield* claimed(active.id)) || (yield* waiting)) return;
    const result = path.join(folder, `${active.id}.json`);
    if (yield* fs.exists(result)) return;
    yield* fs.writeFileString(
      result,
      '{"status":"skipped","commit":null,"step":null,"reason":"Nuko restarted before a maintenance job took the request. Check for updates again."}',
      { mode: 0o600 },
    );
  }).pipe(Effect.ignore);
  yield* recoverLostRequest;

  let pending = false;
  const start = Effect.fn("NukoServerUpdate.start")(function* (
    requested: string,
    serverVersion: string,
  ) {
    const tipBefore = tip;
    const plan = planNukoStart(requested, commit, tipBefore, yield* refreshTip);
    if (plan.kind === "unreachable") {
      return yield* new ServerSelfUpdateError({
        reason: "This server could not reach GitHub to check for the newest Nuko. Try again later.",
      });
    }
    if (plan.kind === "refuse") {
      return yield* new ServerSelfUpdateError({
        reason: "Check for Nuko updates again before starting the update.",
      });
    }
    // Every client already treats this answer as "nothing to restart".
    if (plan.kind === "current") {
      return { targetVersion: serverVersion, method: "desktop-app" as const };
    }
    const targetVersion = plan.commit;
    const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
      Effect.provide(SecureRandom.layerWebCrypto),
    );
    if (pending)
      return yield* new ServerSelfUpdateError({ reason: "A Nuko update is already running." });
    pending = true;
    const updateId = `nuko-${uuid}`;
    const resultPath = path.join(folder, `${updateId}.json`);
    const fail = (reason: string, status: "failed" | "skipped" = "failed") =>
      fs
        .exists(resultPath)
        .pipe(
          Effect.flatMap((exists) =>
            exists
              ? Effect.void
              : fs.writeFileString(
                  resultPath,
                  JSON.stringify({ status, reason, step: null, commit: null }),
                  { mode: 0o600 },
                ),
          ),
        );
    const launch = sandbox
      ? {
          command: executable,
          args: [
            path.join(cwd, "scripts/nuko/service.ts"),
            "update",
            "--sandbox",
            baseDir,
            "--repo",
            repo,
            "--request",
            updateId,
            "--target",
            targetVersion,
          ],
        }
      : platform === "linux"
        ? { command: "systemctl", args: ["--user", "start", "--no-block", "nuko-update.service"] }
        : platform === "win32"
          ? {
              command: "powershell.exe",
              args: [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                'Start-ScheduledTask -TaskName ("Nuko-Update-" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) -ErrorAction Stop',
              ],
            }
          : { command: "launchctl", args: ["kickstart", `gui/${uid}/com.nukonova.nuko.update`] };
    // Taking the request back atomically means no job took it, so this process owns its result.
    const withdraw = fs.rename(mailbox, `${mailbox}.withdrawn`).pipe(
      Effect.andThen(fs.remove(`${mailbox}.withdrawn`, { force: true })),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    let posted = false;
    const task = Effect.gen(function* () {
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
      if (yield* readActive) return yield* fail("Another Nuko update is running.", "skipped");
      yield* fs.writeFileString(
        marker,
        activeRecord(updateId, targetVersion, yield* Clock.currentTimeMillis),
        { mode: 0o600 },
      );
      if (!sandbox) {
        yield* refreshInstalledScripts;
        const temp = path.join(folder, `${updateId}.request`);
        yield* fs.writeFileString(temp, `${updateId}\n${targetVersion}\n`, { mode: 0o600 });
        yield* fs.rename(temp, mailbox);
        posted = true;
      }
      if (sandbox) {
        const launched = yield* runner.run({ ...launch, cwd, timeout: "3 hours" });
        if (launched.code !== 0 && !(yield* fs.exists(resultPath))) {
          return yield* fail(
            "Could not start or complete the Nuko maintenance job. Check the service log.",
          );
        }
      } else {
        // A launch that times out may still have started the job, so only a refusal fails.
        const launched = yield* runner
          .run({ ...launch, cwd, timeout: "15 seconds" })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (launched !== undefined && launched.code !== 0 && (yield* withdraw)) {
          return yield* fail(
            "Could not start or complete the Nuko maintenance job. Check the service log.",
          );
        }
        // A scheduled run that is already going takes the request over before it switches builds;
        // otherwise the next run, started once it ends, reads it. A job blocked by another
        // maintenance job puts the request back.
        const deadline = (yield* Clock.currentTimeMillis) + 4 * 3_600_000;
        const progress = path.join(folder, `${updateId}.progress.json`);
        yield* Effect.sleep("20 seconds");
        while (!(yield* fs.exists(resultPath))) {
          if (!(yield* fs.exists(mailbox))) {
            yield* recoverAbandonedClaims;
            yield* Effect.sleep("1 second");
            continue;
          }
          if ((yield* Clock.currentTimeMillis) >= deadline && (yield* withdraw)) {
            yield* fs.remove(progress, { force: true });
            return yield* fail(
              "The scheduled update job did not accept the request. Check whether it is still running and whether the maintenance scripts are current.",
              "skipped",
            );
          }
          if (!(yield* fs.exists(progress))) {
            yield* fs.writeFileString(
              progress,
              '{"step":"Waiting for another maintenance job to finish"}',
              { mode: 0o600 },
            );
          }
          yield* runner.run({ ...launch, cwd, timeout: "15 seconds" }).pipe(Effect.ignore);
          yield* Effect.sleep("30 seconds");
        }
      }
      yield* Effect.repeat(fs.exists(resultPath), {
        schedule: Schedule.spaced("1 second"),
        until: (finished) => finished,
      });
    }).pipe(
      Effect.catchCause(() =>
        Effect.gen(function* () {
          // A job that took the request reports its own result.
          if (posted && !(yield* withdraw)) return;
          yield* fail("Could not start the Nuko maintenance job. Check the service log.");
        }).pipe(Effect.ignore),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          pending = false;
        }),
      ),
    );
    yield* task.pipe(Effect.forkDetach);
    return { targetVersion, method: "boot-service" as const, updateId };
  });

  return { commit, latest, refreshTip, outcome, start, step, readActive };
});

type NukoServerUpdate = NonNullable<Effect.Success<ReturnType<typeof makeNukoServerUpdate>>>;

export const withNukoUpdateCapability = Effect.fn("NukoServerUpdate.capability")(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  nuko: NukoServerUpdate | undefined,
) {
  if (!nuko) return descriptor;
  const latestCommit = yield* nuko.latest;
  const activeUpdate = yield* nuko.readActive;
  return {
    ...descriptor,
    capabilities: {
      ...descriptor.capabilities,
      serverSelfUpdate: "boot-service" as const,
      serverSelfUpdateProgress: true,
      nukoUpdate: {
        installedCommit: nuko.commit,
        ...(activeUpdate === undefined ? {} : { activeUpdate }),
        ...(latestCommit === undefined ? {} : { latestCommit }),
      },
    },
  };
});

export function nukoUpdateTipChanges(
  nuko: NukoServerUpdate | undefined,
  enabled: boolean | undefined,
  initial: ExecutionEnvironmentDescriptor["capabilities"]["nukoUpdate"],
) {
  if (!nuko || !enabled) return undefined;
  const status = Effect.gen(function* () {
    const latestCommit = yield* nuko.latest;
    const activeUpdate = yield* nuko.readActive;
    return {
      ...(latestCommit === undefined ? {} : { latestCommit }),
      ...(activeUpdate === undefined ? {} : { activeUpdate }),
    };
  });
  const { installedCommit: _installed, ...initialStatus } = initial ?? {};
  return Stream.concat(
    Stream.succeed(initialStatus),
    Stream.fromEffectSchedule(status, Schedule.spaced("3 seconds")),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.drop(1),
    Stream.map((payload) => ({ version: 1 as const, type: "nukoUpdateTip" as const, payload })),
  );
}

type NukoUpdateTip = Extract<ServerConfigStreamEvent, { type: "nukoUpdateTip" }>["payload"];

/**
 * Keeps snapshots sent after connecting on the newest update tip. A rename resends the config
 * snapshot from the connection's start, and the tip stream sends only changes, so without this a
 * newer tip would stay overwritten until it changed again.
 */
export const keepNukoUpdateTip = <E, R>(events: Stream.Stream<ServerConfigStreamEvent, E, R>) =>
  events.pipe(
    Stream.mapAccum(
      (): NukoUpdateTip | undefined => undefined,
      (
        tip,
        event,
      ): readonly [NukoUpdateTip | undefined, ReadonlyArray<ServerConfigStreamEvent>] => {
        if (event.type === "nukoUpdateTip") return [event.payload, [event]];
        if (event.type !== "snapshot" || tip === undefined) return [tip, [event]];
        const environment = event.config.environment;
        const nuko = environment.capabilities.nukoUpdate;
        if (!nuko) return [tip, [event]];
        return [
          tip,
          [
            {
              ...event,
              config: {
                ...event.config,
                environment: {
                  ...environment,
                  capabilities: {
                    ...environment.capabilities,
                    nukoUpdate: { installedCommit: nuko.installedCommit, ...tip },
                  },
                },
              },
            },
          ],
        ];
      },
    ),
  );

export function nukoUpdateLifecycle(
  nuko: NukoServerUpdate | undefined,
  update: { readonly id: string; readonly targetVersion: string } | undefined,
  snapshot: Effect.Effect<{ readonly events: ReadonlyArray<ServerLifecycleStreamEvent> }>,
) {
  if (
    !nuko ||
    !update ||
    !requestPattern.test(update.id) ||
    !commitPattern.test(update.targetVersion)
  ) {
    return undefined;
  }
  return Stream.fromEffectSchedule(
    Effect.gen(function* () {
      const outcome = yield* nuko.outcome(update.id, update.targetVersion);
      const step = outcome ? undefined : yield* nuko.step(update.id);
      if (!outcome && !step) return [];
      const current = yield* snapshot;
      return current.events.flatMap((event) =>
        event.type === "ready"
          ? [
              {
                ...event,
                payload: {
                  ...event.payload,
                  ...(outcome ? { updateOutcome: outcome } : {}),
                  ...(step ? { nukoUpdateStep: step } : {}),
                },
              },
            ]
          : [],
      );
    }),
    Schedule.spaced("1 second"),
  ).pipe(Stream.flatMap((events) => Stream.fromIterable(events)));
}
