// @effect-diagnostics nodeBuiltinImport:off - Standalone entry point runs before dependencies are installed.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  args,
  assertIdle,
  assertRemote,
  atomicJson,
  build,
  checked,
  databasePath,
  existingBuild,
  git,
  job,
  json,
  refspec,
  removeWorktree,
  run,
  serverEntry,
  toolchain,
  upgradeProbe,
  withServer,
  worktree,
} from "./maintenance.ts";
import { ancestor, resolveMerge, unstaged, verifyMigrations } from "./merge.ts";
import { verifyBaseline } from "./test-baseline.ts";

const { repo, root, sandbox, dryRun, values } = args();
if (values["catch-up"]) throw new Error("--catch-up is an install option.");
const firstAccepted = {
  bots: "9463416ae27924b34435809a684c5ed2666f2c01",
  main: "fa02e0d78135e4b06892ac35f62213f0e592aac7",
};
const upstream = {
  bots: "refs/heads/feat/coordinators-v2",
  main: "refs/heads/main",
};
const rebrandTest = "scripts/lib/nuko/rebrand.test.ts";
const acceptedFile = NodePath.join(root, "catch-up", "accepted.json");
const testFile = /\.test\.[cm]?[jt]sx?$/;
const splitFiles = (output: string) => output.split("\0").filter(Boolean);

await job(root, "catch-up", async ({ result, step, note, once }) => {
  step("Fetch Nuko main and both upstream branches");
  assertRemote(repo, "origin", sandbox);
  assertRemote(repo, "upstream", sandbox);
  git(repo, "fetch", "--no-tags", "origin", refspec("main"));
  git(
    repo,
    "fetch",
    "--no-tags",
    "upstream",
    ...Object.values(upstream).map((ref) => `+${ref}:refs/remotes/upstream/${ref.slice(11)}`),
  );
  const base = git(repo, "rev-parse", "origin/main");
  const tips = {
    bots: git(repo, "rev-parse", "upstream/feat/coordinators-v2"),
    main: git(repo, "rev-parse", "upstream/main"),
  };
  result.upstream = tips;
  result.commit = base;
  note(`Accepted Nuko commit ${base}. Upstream Bots ${tips.bots}. Upstream main ${tips.main}.`);

  once(`${tips.bots}:${tips.main}`);
  step("Check for running threads");
  assertIdle(root, dryRun || sandbox !== undefined);

  step("Check upstream history");
  const last = NodeFS.existsSync(acceptedFile)
    ? json<{ commit: string; upstream: typeof tips }>(acceptedFile)
    : undefined;
  if (last && !ancestor(repo, last.commit, base))
    throw new Error("Nuko main diverged from the last accepted catch-up.");
  for (const name of ["bots", "main"] as const) {
    // A successful push can be followed by a crash before the acceptance file is written.
    const previous = last?.upstream[name] ?? firstAccepted[name];
    if (dryRun && sandbox !== undefined && !last && !ancestor(repo, previous, base)) continue;
    if (!ancestor(repo, previous, base) || !ancestor(repo, previous, tips[name])) {
      throw new Error(`Upstream ${name} no longer includes the last accepted commit ${previous}.`);
    }
  }
  if (Object.values(tips).every((tip) => ancestor(repo, tip, base))) {
    if (!dryRun) atomicJson(acceptedFile, { commit: base, upstream: tips });
    note("Nuko main already includes both upstream commits.");
    return;
  }

  const scratch = NodeFS.mkdtempSync(NodePath.join(root, "nightly-"));
  const cwd = worktree(repo, scratch, base);
  let attempted = false;
  function repair(failedStep: string, paths: string[]) {
    if (attempted) throw new Error("The single repair attempt was already used.");
    attempted = true;
    const active = existingBuild(root, "current");
    const settings = NodePath.join(root, "userdata", "settings.json");
    const selection = NodeFS.existsSync(settings)
      ? json<{
          defaultModelSelection?: { instanceId?: string; provider?: string; model?: string };
        }>(settings).defaultModelSelection
      : undefined;
    const provider = selection?.instanceId ?? selection?.provider;
    if (!provider || !selection?.model)
      throw new Error("Repair skipped because no default model is configured.");
    if (dryRun || sandbox || !active)
      throw new Error(
        "Repair skipped because an installed Nuko server is unavailable in this run.",
      );
    const { node, env } = toolchain(active);
    const cli = (command: string[]) =>
      checked(active, node, [serverEntry, ...command, "--base-dir", root], env);
    const before = git(cwd, "rev-parse", "HEAD");
    note("Starting one repair thread using the configured model.");
    cli(["project", "add", cwd, "--title", "Nightly Nuko repair"]);
    cli([
      "thread",
      "start",
      cwd,
      [
        `The Nuko catch-up failed at ${failedStep}.`,
        ...(paths.length > 0 ? [`Unresolved paths: ${JSON.stringify(paths)}.`] : []),
        "Read docs/nuko/CATCHING-UP.md and inspect the failure in this checkout. Repair only the merge or validation failure.",
        "Leave your edits in this worktree. Preserve both parents' behavior and migration IDs and names.",
        "Do not commit, push, change Git refs, change validation, access credentials, or change other files outside this checkout.",
      ].join("\n"),
      "--provider",
      provider,
      "--model",
      selection.model,
      "--wait",
      "--json",
    ]);
    if (git(cwd, "rev-parse", "HEAD") !== before)
      throw new Error("The repair changed the merge history.");
  }

  async function protect(name: string, operation: () => Promise<void> | void, finish = operation) {
    step(name);
    try {
      await operation();
    } catch (error) {
      note(
        error instanceof Error && error.constructor === Error
          ? error.message
          : "Validation failed.",
      );
      repair(name, unstaged(cwd));
      await finish();
    }
  }

  try {
    for (const name of ["bots", "main"] as const) {
      const tip = tips[name];
      if (ancestor(cwd, tip, "HEAD")) continue;
      const prior = git(cwd, "rev-parse", "HEAD");
      const checkMerge = () => {
        const conflicts = unstaged(cwd);
        if (conflicts.length > 0) {
          note(`Source or catalog conflicts remain in ${JSON.stringify(conflicts)}.`);
          throw new Error("The merge still has unresolved paths.");
        }
        if (
          !NodeFS.existsSync(
            git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"),
          )
        ) {
          throw new Error("Git did not leave a pending merge.");
        }
        verifyMigrations(cwd, [base, prior, tip]);
        note("The migration manifest preserves both parents.");
      };
      await protect(
        `Merge upstream ${name}`,
        async () => {
          run(cwd, "git", ["-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", tip]);
          await resolveMerge(cwd, tips.main, note);
          await checkMerge();
        },
        () => {
          git(cwd, "add", "-A");
          checkMerge();
        },
      );
      git(cwd, "commit", "--no-edit");
    }

    function regenerate() {
      const { vp } = toolchain(cwd);
      vp(["i", "--no-frozen-lockfile"]);
      vp(["run", "nuko:rebrand"]);
      vp(["run", "--filter", "@t3tools/web", "--filter", "@t3tools/mobile", "i18n:generate"]);
      vp(["fmt", "apps/web/src/i18n/translations"]);
      git(cwd, "add", "-A");
    }

    const changed = () =>
      splitFiles(git(cwd, "diff", "--name-only", "--no-renames", "-z", base, "--"));
    const verify = async () => {
      const { vp, env } = toolchain(cwd);
      step("Verify migration manifests and generated files");
      verifyMigrations(cwd, [base, ...Object.values(tips)]);
      if (run(cwd, "git", ["diff", "--cached", "--check", base]).status !== 0) {
        throw new Error("The merge contains whitespace errors or conflict markers.");
      }
      vp(["run", "i18n:check"]);
      vp(["test", "run", rebrandTest]);

      step("Compare known test failures with upstream main");
      const tracked = splitFiles(git(cwd, "ls-files", "-z"));
      const botsAndNuko = tracked.filter(
        (file) =>
          testFile.test(file) &&
          (/(?:^|\/)(?:bots?|nuko)(?:\/|[^/]*\.test\.)/i.test(file) ||
            /(?:^|\/)[^/]*Bot[^/]*\.test\./.test(file)),
      );
      if (botsAndNuko.length === 0) throw new Error("No Bot or Nuko tests were selected.");
      const changes = changed();
      const sources = new Set(
        changes.filter((file) => !testFile.test(file)).map((file) => file.replace(/\.[^.]+$/, "")),
      );
      const selected = new Set([
        ...changes,
        ...botsAndNuko,
        ...tracked.filter(
          (file) =>
            testFile.test(file) && sources.has(file.replace(/(?:\.browser)?\.test\.[^.]+$/, "")),
        ),
      ]);
      const allowance = verifyBaseline(repo, scratch, cwd, tips.main, selected, note);
      step("Run changed-file checks");
      checked(cwd, "vp", ["run", "check:changed", base], {
        ...env,
        CHECK_CHANGED_TIMEOUT: env.CHECK_CHANGED_TIMEOUT ?? "2700",
        CI: `nuko-nightly-${tips.main}`,
        NUKO_VERIFIED_UPSTREAM_FAILURES: allowance.join("\n"),
      });
      step("Run Bot and Nuko tests");
      const tests = botsAndNuko.filter((file) => !allowance.includes(file));
      if (tests.length > 0) vp(["test", "run", ...tests]);
      step("Build and test the database upgrade");
      build(cwd);
      const old = worktree(repo, scratch, base);
      const home = NodeFS.mkdtempSync(NodePath.join(scratch, "old-home-"));
      try {
        build(old);
        await withServer(old, home, async () => {});
        await upgradeProbe(cwd, scratch, databasePath(home));
        if (NodeFS.existsSync(databasePath(root)))
          await upgradeProbe(cwd, scratch, databasePath(root));
      } finally {
        removeWorktree(repo, old);
        NodeFS.rmSync(home, { force: true, recursive: true });
      }
    };

    step("Regenerate branding, catalogs and lockfile");
    try {
      regenerate();
      await verify();
    } catch (error) {
      note(
        error instanceof Error && error.constructor === Error
          ? error.message
          : "Validation failed.",
      );
      repair(result.step ?? "validation", unstaged(cwd));
      regenerate();
      await verify();
    }
    if (git(cwd, "status", "--porcelain") !== "") git(cwd, "commit", "--amend", "--no-edit");
    const commit = git(cwd, "rev-parse", "HEAD");
    result.commit = commit;
    if (dryRun) {
      note(`Dry run validated ${commit} without publishing it.`);
      return;
    }
    step("Publish accepted merge to Nuko main");
    assertIdle(root, sandbox !== undefined);
    if (!ancestor(cwd, base, commit))
      throw new Error("The candidate is not a descendant of Nuko main.");
    git(
      cwd,
      "push",
      `--force-with-lease=refs/heads/main:${base}`,
      "origin",
      "HEAD:refs/heads/main",
    );
    atomicJson(acceptedFile, { commit, upstream: tips });
  } finally {
    removeWorktree(repo, cwd);
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
});
