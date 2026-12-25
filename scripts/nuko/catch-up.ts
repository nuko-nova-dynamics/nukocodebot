// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- Standalone entry point runs before dependencies are installed.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  acceptCommand,
  acceptanceRefspec,
  containedUpstream,
  fetchUpstream,
  firstAccepted,
  hasUnacceptedUpstream,
  nightAlreadyAccepted,
  type Tested,
  publishAcceptance,
  publishCatchUp,
  readAcceptance,
  upstreamUrl,
  type UpstreamTips,
} from "./acceptance.ts";
import {
  type AgentLaunch,
  agentStep,
  args,
  assertCatchUpLeaseIdle,
  assertIdle,
  assertRemote,
  atomicJson,
  beginCatchUpLease,
  catchUpLeaseHolder,
  buildHosts,
  catchUpCycle,
  easternNight,
  checked,
  commandError,
  commandLog,
  endCatchUpLease,
  existingBuild,
  git,
  gitFetch,
  job,
  loadWindowsServiceEnv,
  migrationFile,
  json,
  refspec,
  recordFailure,
  removeWorktree,
  run,
  type Result,
  Skip,
  toolchain,
  verifyUpgrade,
  worktree,
} from "./maintenance.ts";
import { startCatchUpAgent } from "./install-routine.ts";
import { NoBuildHost, remoteRegenerate } from "./remote-build.ts";
import {
  ancestor,
  dropDeletedUpstreamDocs,
  preserveOwnedBots,
  resolveMerge,
  unstaged,
  verifyMigrations,
} from "./merge.ts";
import {
  type GitHubRun,
  readOnGitHub,
  selectTests,
  startOnGitHub,
  stopOnGitHub,
  waitOnGitHub,
} from "./github-verify.ts";
import { verifyOnMac } from "./mac-verify.ts";
import {
  classifyResolutions,
  collectHandEdits,
  type HandResolved,
  type HandState,
  handResolvedAt,
  parseReview,
  recordResolution,
  type ResolutionReview,
  reviewRefusal,
} from "./resolution-review.ts";
import { isRegressionTest, runRegressionSuite } from "./regression-check.ts";
import { verifyOnBoxes } from "./remote-verify.ts";
import { verifyBaseline } from "./test-baseline.ts";

const [phase] = process.argv[2]?.startsWith("--") ? [] : process.argv.splice(2, 1);
const { repo, root, sandbox, dryRun, values } = args();
if (values["catch-up"]) throw new Error("--catch-up is an install option.");
const action = phase ?? (dryRun ? "fallback" : undefined);
if (
  action !== "prepare" &&
  action !== "verify" &&
  action !== "publish" &&
  action !== "fallback" &&
  action !== "accept" &&
  action !== "review"
)
  throw new Error("Use prepare, verify, review, publish, fallback, or accept.");
if (dryRun && !sandbox && action !== "fallback" && action !== "accept")
  throw new Error(
    "Use --dry-run --sandbox for separate phases, or --dry-run to run them together.",
  );

const folder = NodePath.join(root, "catch-up");
const stateFile = NodePath.join(folder, dryRun ? "dry-run.json" : "prepared.json");
const lastFile = NodePath.join(folder, "last.json");
const launchFile = NodePath.join(folder, "agents.json");
const triesFile = NodePath.join(folder, "tries.json");
const lastSkipFile = NodePath.join(folder, "last-skip.json");
const workerAttempt = (worker: string) => {
  const attempts = NodePath.join(folder, "attempts");
  NodeFS.mkdirSync(attempts, { recursive: true, mode: 0o700 });
  // Records older than any cycle the timer still reads. Another run can be renaming its
  // temporary file into place here, so only finished records count and a vanished one is fine.
  for (const name of NodeFS.readdirSync(attempts)) {
    if (!name.endsWith(".json")) continue;
    const file = NodePath.join(attempts, name);
    const modified = NodeFS.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && Date.now() - modified > 2 * 86_400_000)
      NodeFS.rmSync(file, { force: true });
  }
  return NodePath.join(
    attempts,
    `${NodeCrypto.createHash("sha256").update(worker).digest("hex").slice(0, 32)}.json`,
  );
};
const threadId = process.env.T3CODE_THREAD_ID;
const installBrowsers = process.env.NUKO_INSTALL_BROWSERS === "1";
delete process.env.NUKO_INSTALL_BROWSERS;
const rebrandTest = "scripts/lib/nuko/rebrand.test.ts";
// The agent runs this script directly, not through nightly.sh, so the host's settings load here
// too, without replacing what a launcher already set (nightly.sh's PATH, for one).
loadWindowsServiceEnv(root, false);
/**
 * A host with build hosts runs Bots: it never installs, builds or runs checks itself. The build
 * hosts regenerate its merges, and the Mac or instabox boxes run its checks.
 */
const hosts = buildHosts();
/** Vite+ commands that regenerate a merge's lockfile, branding and translation catalogs. */
const regenerateCommands = [
  ["i", "--no-frozen-lockfile"],
  ["run", "nuko:rebrand"],
  [
    "run",
    "--filter",
    "@t3tools/web",
    "--filter",
    "@t3tools/mobile",
    "--filter",
    "@t3tools/desktop",
    "i18n:generate",
  ],
  [
    "fmt",
    "apps/web/src/i18n/translations",
    "apps/mobile/src/i18n/translations",
    "apps/desktop/src/i18n/translations",
  ],
];

type Prepared = HandState & {
  cycle: string;
  /** Read by catch-up scripts from before cycles, which discard a merge from another night. */
  night: string;
  repo: string;
  base: string;
  /** Last accepted Nuko main when `base` already holds unaccepted upstream commits. */
  checkBase?: string;
  tips: UpstreamTips;
  scratch: string;
  cwd: string;
  botPaths?: string[];
  acceptance?: string | undefined;
  /**
   * `rollbackChecked` is absent on a verdict from a script that did not check rollback. `hand`
   * names the paths the agent resolved by hand, which `publish` needs a Codex review of.
   */
  verdict?: {
    tree: string;
    commit: string;
    passed: boolean;
    rollbackChecked?: boolean;
    /** Absent on a verdict from a script that did not run the regression suite. */
    regressionChecked?: boolean;
    hand?: HandResolved | undefined;
    tested?: Tested | undefined;
  } | null;
  github?: (GitHubRun & { readonly refused: string }) | undefined;
  githubUndecided?: string[];
  failedOnGitHub?: string | undefined;
  nobodyCould?: string | undefined;
  /** The last recorded round of the Codex review of the hand-resolved paths. */
  review?: ResolutionReview;
  /** How many times Nuko main moved after `base` and was merged in. */
  mainMoves?: number;
};

/** Moves of Nuko main one catch-up merges before it gives up. */
const maxMainMoves = 3;
const maxTriesPerCycle = 6;
const maxUndecidedOnGitHub = 2;
const hourOfFirstTimerStart = 1;
const hourOfLastHandoverToGitHub = 5;
const hourOfLastTimerStart = 7;
const afterLastTimerStart = () => new Date().getHours() >= hourOfLastTimerStart;
const isLastTry = (tries: number) =>
  tries >= maxTriesPerCycle || (values.scheduled === true && afterLastTimerStart());
const lockWaitMs = Number(process.env.NUKO_CATCH_UP_LOCK_WAIT_MS ?? 10 * 60_000);
const stepOfAgentWithoutFailedCommand = "Run the catch-up routine";

const nobodyCould = (refused: string, github: string) =>
  `No Mac, instabox box or GitHub could run the checks, and this host runs Bots (NUKO_BUILD_HOSTS is set), so it does not run them itself. ${refused} GitHub: ${github.replace(/\.$/, "")}.`;

const stoppedReason = (tries: number, needs: string) =>
  `Stopped after ${tries} ${tries === 1 ? "try" : "tries"} tonight. What it needs: ${needs}`;

const causeOf = (step: string | null, reason: string | null) =>
  `${step}: ${reason}`.replace(/\b[0-9a-f]{7,40}\b|(?<=\/(?:regenerate|tmp)-)\w+|\d+/g, "#");

class TestedOnGitHub extends Skip {}
class NobodyCould extends Skip {}

function reportNightWithoutPlace(skipped: Result) {
  const prepared = NodeFS.existsSync(stateFile) ? json<Prepared>(stateFile) : undefined;
  const last = NodeFS.existsSync(lastFile) ? json<Result>(lastFile) : undefined;
  const isReported = last?.cycle === skipped.cycle && last?.gaveUp === true;
  if (!prepared || prepared.cycle !== skipped.cycle || isReported) return;
  const { github, nobodyCould: earlier } = prepared;
  const needs = github
    ? nobodyCould(github.refused, `the last run could not read ${github.url}: ${skipped.reason}`)
    : earlier && `${earlier} The last run could not try again: ${skipped.reason}`;
  if (!needs || catchUpLeaseHolder(root)) return;
  const tried = NodeFS.existsSync(triesFile)
    ? json<{ cycle: string; tries: number }>(triesFile)
    : undefined;
  const failure: Result = {
    ...skipped,
    status: "failed",
    step: github ? "Read GitHub's result" : "Verify on GitHub",
    reason: stoppedReason(tried && tried.cycle === skipped.cycle ? tried.tries : 0, needs),
    gaveUp: true,
  };
  atomicJson(lastFile, failure);
  recordFailure(root, "catch-up", failure);
}

let terminal = false;
let handoff = false;
let clearLease = false;
let ended: Result | undefined;
/** Set while a verification runs, so the fallback hands only its failures to the agent. */
let verifying = false;
/** Set when `publish` refuses hand-resolved paths without a passing review. */
let unreviewed = false;
await job(
  root,
  "catch-up",
  async ({ result, step, note }) => {
    /** Runs the full catch-up verification suite on `cwd` relative to `base` and `upstreamMain`. */
    async function verifyChecks(options: {
      cwd: string;
      commit: string;
      base: string;
      upstreamMain: string;
      scratch: string;
      migrationParents?: readonly string[];
      /** Install dependencies before checking here; boxes install their own. */
      install?: boolean;
      /** The Nuko main a host runs before this build, when it is not `base`; null for none. */
      rollback?: string | null;
      /** The Nuko main this tree merges, whose every regression test it must keep. */
      nukoMain: string;
      askGitHub?: () => {
        readonly refusal?: string | undefined;
        readonly handOver?: ((started: GitHubRun, refused: string) => void) | undefined;
      };
    }): Promise<Tested | undefined> {
      const { cwd, base, upstreamMain, scratch, migrationParents, rollback = base } = options;
      const { nukoMain } = options;
      step("Verify migration manifests and generated files");
      verifyMigrations(cwd, [...new Set(migrationParents ?? [base, upstreamMain])]);
      // Upstream ships files whose content has trailing whitespace (a vendored .patch, for
      // example), so only a leftover conflict marker fails the merge.
      const markers = run(cwd, "git", ["diff", "--cached", "--check", base])
        .stdout.split("\n")
        .filter((line) => line.includes("leftover conflict marker"));
      if (markers.length > 0) {
        throw new Error(`The merge contains conflict markers: ${markers.slice(0, 5).join("; ")}`);
      }
      const { botsAndNuko, t3Tests, selected } = selectTests(cwd, base);
      // Every heavy check runs on the Mac (NUKO_MAC_HOST) when it is idle and passes them, else
      // on instabox boxes. A host without build hosts runs them only when neither can, and for a
      // sandbox, whose remotes neither can reach; a host with them never does.
      const remoteOptions = {
        repo,
        cwd,
        base,
        rollback,
        upstreamMain,
        selected,
        botsAndNuko,
        t3Tests,
        nukoMain,
        home: root,
        hostScratch: scratch,
        env: process.env,
        step,
        note,
      };
      const said = { mac: "NUKO_MAC_HOST names no Mac", boxes: "they were not tried" };
      const hear = (place: keyof typeof said) => ({
        ...remoteOptions,
        note: (message: string) => {
          said[place] = message;
          note(message);
        },
      });
      const macOptions = hear("mac");
      const mac = sandbox === undefined ? await verifyOnMac(macOptions) : undefined;
      const remote =
        mac !== undefined &&
        (mac.passed || (await verifyOnBoxes({ ...hear("boxes"), hostProbed: mac.hostProbed })));
      if (remote) return { on: mac.passed ? "the Mac" : "instabox boxes" };
      // A full run here took a Bot host down; the timer tries again, unless the Mac failed a check.
      if (hosts.length > 0) {
        if (mac?.failed) throw new Error(`${mac.failed} No instabox box could check it again.`);
        const refused = `Mac: ${said.mac}. Boxes: ${said.boxes}.`;
        const nobody = (github: string) => new NobodyCould(nobodyCould(refused, github));
        if (
          git(cwd, "rev-parse", "HEAD") !== options.commit ||
          git(cwd, "status", "--porcelain") !== ""
        )
          throw new Error("The worktree changed during verification.");
        const { refusal, handOver } = options.askGitHub?.() ?? {};
        if (refusal) throw nobody(refusal);
        step("Verify on GitHub");
        let started: GitHubRun;
        try {
          const { commit } = options;
          started = startOnGitHub({ cwd, commit, base, rollback, upstreamMain, nukoMain, dryRun });
        } catch (error) {
          throw nobody(error instanceof Error ? error.message : String(error));
        }
        note(`GitHub tests ${started.commit}: ${started.url}`);
        console.log(`GitHub tests ${started.commit}: ${started.url}`);
        if (handOver) {
          handOver(started, refused);
          throw new TestedOnGitHub(
            `GitHub tests this merge now, because the Mac and the boxes could not: ${started.url}. The next timer run reads the result.`,
          );
        }
        try {
          const seen = await waitOnGitHub(cwd, started, note);
          if (seen.state === "failed") throw new Error(seen.detail);
          if (seen.state !== "passed") throw nobody(seen.detail);
          note(seen.detail);
        } finally {
          stopOnGitHub(cwd, started);
        }
        return { on: "GitHub", run: started.url };
      }
      // Resolved only here: the candidate's Node pin need not exist on this host to verify remotely.
      const { vp, env, node } = toolchain(cwd);
      if (options.install) {
        step("Install dependencies");
        vp(["i", "--frozen-lockfile"]);
      }
      if (installBrowsers) {
        step("Install Chromium for browser tests");
        checked(
          cwd,
          node,
          ["apps/web/node_modules/playwright/cli.js", "install", "--only-shell", "chromium"],
          env,
        );
        checked(
          cwd,
          node,
          [
            "apps/server/node_modules/playwright-core/cli.js",
            "install",
            "--only-shell",
            "chromium",
          ],
          env,
        );
      }
      vp(["run", "i18n:check"]);
      vp(["test", "run", rebrandTest]);

      // Before the long checks: a red suite needs the agent, whatever else passes.
      step("Run the regression suite");
      const suite = runRegressionSuite({
        cwd,
        nukoMain,
        report: NodePath.join(scratch, "regression-suite.json"),
        node,
        env,
      });
      if (!suite.ran) note(`Skipped the regression suite: ${suite.reason}.`);

      step("Compare known test failures with upstream main");
      const allowance = verifyBaseline(repo, scratch, cwd, upstreamMain, selected, note);
      step("Run changed-file checks");
      checked(
        cwd,
        "vp",
        ["run", "check:changed", base],
        {
          ...env,
          // Each step may take two hours on a machine busy with other work; the run gets four.
          CHECK_CHANGED_TIMEOUT: env.CHECK_CHANGED_TIMEOUT ?? "7200",
          CI: `nuko-nightly-${upstreamMain}`,
          NUKO_VERIFIED_UPSTREAM_FAILURES: allowance.join("\n"),
        },
        4 * 3_600_000,
      );
      // A regression test is never excused, even if a stale list names it.
      const excused = new Set(allowance.filter((file) => !isRegressionTest(file)));
      step("Run Bot and Nuko tests");
      const tests = botsAndNuko.filter((file) => !excused.has(file));
      if (tests.length > 0) vp(["test", "run", ...tests]);
      step("Run the t3 tests");
      const t3Run = t3Tests.filter((file) => !excused.has(file));
      if (t3Run.length > 0) vp(["test", "run", ...t3Run]);
      step("Build and test the database upgrade");
      await verifyUpgrade({ repo, cwd, scratch, base, rollback, root });
      return { on: "the catch-up host" };
    }

    /** Verifies current Nuko main and publishes only its upstream acceptance record. */
    async function accept() {
      step("Fetch Nuko main and upstream main");
      assertRemote(repo, "origin", sandbox);
      const hasRemote = run(repo, "git", ["remote", "get-url", "upstream"]).status === 0;
      if (hasRemote) assertRemote(repo, "upstream", sandbox);
      if (sandbox && !hasRemote) throw new Error("Configure a sandbox upstream bare clone.");
      gitFetch(repo, "--no-tags", "--prune", "origin", refspec("main"), acceptanceRefspec);
      const commit = git(repo, "rev-parse", "origin/main");
      const tips = fetchUpstream(repo, hasRemote ? "upstream" : upstreamUrl);
      result.commit = commit;
      result.upstream = tips;

      step("Check upstream history");
      const { record, ref } = readAcceptance(repo, root);
      if (record && !ancestor(repo, record.commit, commit))
        throw new Error("Nuko main diverged from the last accepted catch-up.");
      const previous = record?.upstream.main ?? firstAccepted.main;
      if (!ancestor(repo, previous, commit) || !ancestor(repo, previous, tips.main))
        throw new Error(`Upstream main no longer includes the last accepted commit ${previous}.`);
      const upstreamMain = containedUpstream(repo, commit, tips.main, previous);
      if (!upstreamMain) {
        result.upstream = { main: previous };
        const message = `Nuko main ${commit} already has accepted upstream history (${previous}). Nothing to accept.`;
        note(message);
        console.log(message);
        return;
      }
      result.upstream = { main: upstreamMain };
      const base = record?.commit ?? previous;
      const scratch = NodeFS.mkdtempSync(NodePath.join(folder, "accept-"));
      const cwd = worktree(repo, scratch, commit);
      try {
        const tested = await verifyChecks({
          cwd,
          commit,
          base,
          upstreamMain,
          scratch,
          install: true,
          // Without an acceptance record `base` is upstream's commit, which no host runs.
          rollback: record?.commit ?? null,
          nukoMain: commit,
        });
        if (git(cwd, "rev-parse", "HEAD") !== commit || git(cwd, "status", "--porcelain") !== "")
          throw new Error("The worktree changed during verification.");
        if (dryRun) {
          const message = `Dry run verified ${commit} (upstream main ${upstreamMain}) without publishing the acceptance record.`;
          note(message);
          console.log(message);
          return;
        }
        step("Publish acceptance record");
        assertRemote(cwd, "origin", sandbox);
        gitFetch(cwd, "--no-tags", "origin", refspec("main"));
        const beforePushMain = git(cwd, "rev-parse", "refs/remotes/origin/main");
        if (!ancestor(cwd, commit, beforePushMain))
          throw new Error(`Nuko main moved away from ${commit} while verification ran.`);
        const acceptedNight = easternNight(new Date(result.at));
        publishAcceptance(cwd, commit, upstreamMain, ref, acceptedNight, tested);
        atomicJson(NodePath.join(folder, "accepted.json"), {
          commit,
          upstream: { main: upstreamMain },
          night: acceptedNight,
        });
        gitFetch(cwd, "--no-tags", "origin", refspec("main"));
        const currentMain = git(cwd, "rev-parse", "refs/remotes/origin/main");
        if (currentMain !== commit) {
          const latestTips = fetchUpstream(cwd, hasRemote ? "upstream" : upstreamUrl);
          if (hasUnacceptedUpstream(cwd, currentMain, latestTips.main, upstreamMain)) {
            throw new Error(
              `Accepted ${commit} (upstream main ${upstreamMain}), but Nuko main moved to ${currentMain} with newer unaccepted upstream commits. Run \`${acceptCommand}\` again to accept current main.`,
            );
          }
        }
        const message = `Accepted ${commit} (upstream main ${upstreamMain}).`;
        note(message);
        console.log(message);
      } finally {
        removeWorktree(repo, cwd);
        NodeFS.rmSync(scratch, { recursive: true, force: true });
      }
    }

    if (action === "accept") {
      await accept();
      return;
    }

    const allowedMissing = dryRun || sandbox !== undefined;
    result.threadId = threadId;
    let state = NodeFS.existsSync(stateFile) ? json<Prepared>(stateFile) : undefined;
    // Verifying and publishing finish the cycle the merge was prepared in, even after it ends.
    const cycle =
      (action === "verify" || action === "publish") && state
        ? (state.cycle ?? `${state.night}T00`)
        : catchUpCycle(new Date(result.at));
    result.cycle = cycle;
    const last = NodeFS.existsSync(lastFile) ? json<Result>(lastFile) : undefined;
    const done = !dryRun && last?.cycle === cycle && last.status !== "skipped";
    const tried = NodeFS.existsSync(triesFile)
      ? json<{ cycle: string; tries: number; last?: boolean }>(triesFile)
      : undefined;
    let tries = tried?.cycle === cycle ? tried.tries : 0;
    let trying = false;
    let unplacedBefore: string | undefined;
    const resumed =
      action === "fallback" &&
      done &&
      last.status === "failed" &&
      (!values.scheduled ||
        ((tries < maxTriesPerCycle || state?.github !== undefined) && !last.gaveUp))
        ? last
        : undefined;
    const giveUp = (error: Error, needs: string) => {
      terminal = true;
      result.gaveUp = true;
      return new Error(stoppedReason(tries, needs), { cause: error.cause });
    };
    if (state && state.repo !== repo)
      throw new Error("The prepared worktree belongs to another repository.");
    const idle = () => {
      // The agent this cycle's fallback started works in the prepared worktree between commands.
      const worker =
        action === "fallback" && NodeFS.existsSync(launchFile)
          ? json<{ launches: AgentLaunch[] }>(launchFile)
              .launches.filter((launch) => launch.cycle === cycle)
              .at(-1)?.threadId
          : undefined;
      const busy = assertIdle(root, allowedMissing, result.threadId, worker);
      if (busy > 0) note(`Went ahead past the quiet time while ${busy} threads were busy.`);
    };
    const save = (prepared: Prepared) => atomicJson(stateFile, prepared);
    const pendingMerge = (cwd: string) =>
      NodeFS.existsSync(
        git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"),
      );

    /**
     * Merges upstream main, then any newer Nuko main, into the worktree. Returns the paths a merge
     * left unresolved; it resumes that merge on the next call.
     */
    async function merge(prepared: Prepared) {
      const { cwd, tips } = prepared;
      // The agent's commits and edits since the last merge or commit the script made.
      collectHandEdits(prepared);
      save(prepared);
      for (;;) {
        const pending = pendingMerge(cwd);
        const tip = pending
          ? git(cwd, "rev-parse", "MERGE_HEAD")
          : [tips.main, prepared.base].find((commit) => !ancestor(cwd, commit, "HEAD"));
        if (!tip) return [];
        const upstream = tip === tips.main;
        step(upstream ? "Merge upstream main" : "Merge the newer Nuko main");
        if (!pending) {
          const mergeArgs = ["-c", "rerere.enabled=false", "merge", "--no-ff", "--no-commit", tip];
          const merging = run(cwd, "git", mergeArgs);
          if (!pendingMerge(cwd)) {
            if (merging.status !== 0) throw commandError(cwd, "git", mergeArgs, merging);
            throw new Error("Git did not leave a pending merge.");
          }
          // Nuko main owns these paths, so only upstream's changes to them are ignored.
          if (upstream) {
            const collisions = preserveOwnedBots(cwd, tip);
            prepared.botPaths = collisions;
            save(prepared);
            result.botPaths = collisions;
            if (collisions.length > 0) {
              const message = `Ignored upstream changes at Nuko-owned Bot paths. Report to the owner: ${JSON.stringify(collisions)}`;
              note(message);
              console.log(message);
            }
            const droppedDocs = dropDeletedUpstreamDocs(cwd, tip);
            if (droppedDocs.length > 0)
              note(`Kept deleted upstream docs deleted: ${JSON.stringify(droppedDocs)}`);
          }
          // A host that runs Bots rebrands with its installed build instead of installing.
          const tools =
            hosts.length > 0 || values["no-install"]
              ? (existingBuild(root, "current") ?? null)
              : undefined;
          await resolveMerge(cwd, tip, note, tools);
        }
        const conflicts = unstaged(cwd);
        if (conflicts.length > 0) {
          recordResolution(prepared, tip, prepared.scratch);
          save(prepared);
          note(`Unresolved paths: ${JSON.stringify(conflicts)}`);
          return conflicts;
        }
        git(cwd, "add", "-A");
        try {
          verifyMigrations(cwd, [prepared.base, "HEAD", tip]);
        } catch (error) {
          if (!(error instanceof Error) || error.constructor !== Error) throw error;
          recordResolution(prepared, tip, prepared.scratch);
          save(prepared);
          note(error.message);
          return [migrationFile];
        }
        git(cwd, "commit", "--no-edit");
        classifyResolutions(prepared);
        prepared.known = git(cwd, "rev-parse", "HEAD");
        save(prepared);
      }
    }

    function startNextTry(refused: string, github: string) {
      if (values.scheduled === true && tries >= maxTriesPerCycle)
        throw giveUp(new Error(), nobodyCould(refused, github));
      if (action === "fallback" && !trying) countTry();
    }

    function countTry() {
      trying = true;
      tries += 1;
      atomicJson(triesFile, { cycle, tries, last: isLastTry(tries) });
    }

    /** The prepared merge and its unresolved paths, or undefined when there is nothing to merge. */
    async function prepare() {
      terminal = true;
      step("Check for running threads");
      idle();
      if (action === "fallback" && !dryRun) {
        if (values.scheduled && tries >= maxTriesPerCycle)
          throw giveUp(new Error(), last?.cycle === cycle ? last.reason! : "See its last logs.");
        countTry();
        if (resumed)
          note(
            `Try ${tries} of ${maxTriesPerCycle}, after "${resumed.step}" failed: ${resumed.reason}`,
          );
      }
      // An agent can still be verifying an earlier cycle's merge; only a new catch-up replaces it.
      if (state && state.cycle !== cycle) {
        if (state.github) stopOnGitHub(repo, state.github);
        removeWorktree(repo, state.cwd);
        NodeFS.rmSync(state.scratch, { recursive: true, force: true });
        NodeFS.unlinkSync(stateFile);
        state = undefined;
      }
      if (!state) {
        step("Fetch Nuko main and upstream main");
        assertRemote(repo, "origin", sandbox);
        assertRemote(repo, "upstream", sandbox);
        gitFetch(repo, "--no-tags", "--prune", "origin", refspec("main"), acceptanceRefspec);
        const base = git(repo, "rev-parse", "origin/main");
        const tips = fetchUpstream(repo, "upstream");
        result.upstream = tips;
        result.commit = base;

        step("Check upstream history");
        const { record, ref } = readAcceptance(repo, root);
        if (record && !ancestor(repo, record.commit, base))
          throw new Error("Nuko main diverged from the last accepted catch-up.");
        const previous = record?.upstream.main ?? firstAccepted.main;
        if (!ancestor(repo, previous, base) || !ancestor(repo, previous, tips.main))
          throw new Error(`Upstream main no longer includes the last accepted commit ${previous}.`);
        if (
          values.night !== undefined &&
          nightAlreadyAccepted({
            event: process.env.GITHUB_EVENT_NAME,
            night: values.night,
            record,
          })
        ) {
          const message = `Night ${values.night} was already accepted (${record!.commit}). Nothing to merge.`;
          note(message);
          console.log(message);
          return undefined;
        }
        if (ancestor(repo, tips.main, previous)) {
          const message = `Nuko main already includes upstream main ${tips.main}. Nothing to merge.`;
          note(message);
          console.log(message);
          clearLease = true;
          return undefined;
        }
        const scratch = NodeFS.mkdtempSync(NodePath.join(folder, "nightly-"));
        const checkBase = hasUnacceptedUpstream(repo, base, tips.main, previous)
          ? (record?.commit ?? previous)
          : base;
        state = {
          cycle,
          night: values.night ?? easternNight(new Date(result.at)),
          repo,
          base,
          checkBase,
          tips,
          scratch,
          cwd: worktree(repo, scratch, base),
          acceptance: ref,
          known: base,
        };
        save(state);
      }

      result.upstream = state.tips;
      result.botPaths = state.botPaths;
      result.commit = state.base;
      const conflicts = await merge(state);
      console.log(
        JSON.stringify({
          worktree: state.cwd,
          unresolved: conflicts,
          verified: conflicts.length === 0 && passedVerifyAsItStands(state),
          ...(state.failedOnGitHub === undefined ? {} : { failedOnGitHub: state.failedOnGitHub }),
        }),
      );
      terminal = false;
      return { prepared: state, conflicts };
    }

    async function readGitHub(prepared: Prepared) {
      const { cwd, github: asked } = prepared;
      if (!asked) return false;
      step("Read GitHub's result");
      const finish = () => {
        if (!stopOnGitHub(cwd, asked)) note(`Could not delete ${asked.ref} on GitHub.`);
        prepared.github = undefined;
        save(prepared);
      };
      if (
        git(cwd, "rev-parse", "HEAD") !== asked.commit ||
        git(cwd, "status", "--porcelain") !== ""
      ) {
        const dropped = `the merge changed after GitHub started on ${asked.commit}, so that run was dropped`;
        note(dropped);
        finish();
        startNextTry(asked.refused, dropped);
        return false;
      }
      const isLastReader = values.scheduled !== true && afterLastTimerStart();
      const { state: outcome, detail } = isLastReader
        ? await waitOnGitHub(cwd, asked, note)
        : readOnGitHub(cwd, asked);
      note(detail);
      if (outcome === "waiting") {
        if (!afterLastTimerStart()) throw new TestedOnGitHub(detail);
        finish();
        terminal = true;
        result.gaveUp = true;
        throw new Error(
          stoppedReason(
            tries,
            nobodyCould(asked.refused, `no result by ${hourOfLastTimerStart}:00 AM (${asked.url})`),
          ),
        );
      }
      finish();
      if (outcome === "undecided") startNextTry(asked.refused, detail);
      else if (action === "fallback") trying = true;
      if (outcome === "failed") {
        prepared.failedOnGitHub = detail;
        save(prepared);
        throw new Error(detail);
      }
      if (outcome === "undecided") {
        prepared.githubUndecided = [...(prepared.githubUndecided ?? []), detail];
        unplacedBefore = nobodyCould(asked.refused, detail);
        save(prepared);
        return false;
      }
      prepared.verdict = {
        commit: asked.commit,
        tree: asked.tree,
        passed: true,
        rollbackChecked: true,
        regressionChecked: true,
        hand: handResolvedAt(prepared, asked.commit),
        tested: { on: "GitHub", run: asked.url },
      };
      save(prepared);
      return true;
    }

    function handOverToGitHub(prepared: Prepared) {
      return (started: GitHubRun, refused: string) => {
        prepared.github = { ...started, refused };
        save(prepared);
        clearLease = true;
        if (resumed)
          atomicJson(lastFile, {
            ...resumed,
            status: "skipped",
            reason: `Resumed after "${resumed.step}" failed. GitHub tests the merge: ${started.url}`,
          });
      };
    }

    async function verify(prepared: Prepared) {
      verifying = true;
      if (await readGitHub(prepared)) {
        verifying = false;
        return;
      }
      const { cwd, base, checkBase, tips, scratch } = prepared;
      prepared.verdict = null;
      prepared.failedOnGitHub = undefined;
      unplacedBefore ??= prepared.nobodyCould;
      prepared.nobodyCould = undefined;
      save(prepared);
      step("Check for running threads");
      idle();
      const conflicts = await merge(prepared);
      if (conflicts.length > 0)
        throw new Error(`Unresolved paths in ${cwd}: ${JSON.stringify(conflicts)}`);

      function regenerate() {
        if (hosts.length === 0) {
          const { vp, env } = toolchain(cwd);
          const temporary = NodeFS.mkdtempSync(NodePath.join(scratch, "tmp-"));
          env.TMPDIR = temporary;
          try {
            for (const command of regenerateCommands) vp(command);
          } finally {
            NodeFS.rmSync(temporary, { recursive: true, force: true });
          }
        } else {
          try {
            remoteRegenerate({
              hosts,
              cwd,
              base,
              origin: git(repo, "remote", "get-url", "origin"),
              commands: regenerateCommands,
              note,
            });
          } catch (error) {
            if (error instanceof NoBuildHost)
              throw new Skip(`${error.message} This host does not regenerate merges itself.`);
            throw error;
          }
        }
        git(cwd, "add", "-A");
      }

      step("Regenerate branding, catalogs and lockfile");
      try {
        regenerate();
      } catch (error) {
        // What the failed attempt wrote is the script's, not the agent's, on the next verify.
        git(cwd, "add", "-A");
        prepared.known = git(cwd, "write-tree");
        save(prepared);
        throw error;
      }
      if (git(cwd, "status", "--porcelain") !== "")
        git(cwd, "commit", "-m", "Regenerate and resolve the Nuko catch-up");
      const commit = git(cwd, "rev-parse", "HEAD");
      const tree = git(cwd, "rev-parse", "HEAD^{tree}");
      prepared.known = commit;
      const hand = handResolvedAt(prepared, commit);
      prepared.verdict = { commit, tree, passed: false, hand };
      save(prepared);
      const askGitHub = () => {
        const undecided = prepared.githubUndecided ?? [];
        if (undecided.length >= maxUndecidedOnGitHub)
          return {
            refusal: `${undecided.length} runs tonight ended without a decision, the last one: ${undecided.at(-1)}`,
          };
        const hour = new Date().getHours();
        if (!dryRun && hour >= hourOfFirstTimerStart && hour < hourOfLastHandoverToGitHub)
          return { handOver: handOverToGitHub(prepared) };
        return values.scheduled === true
          ? { refusal: `after ${hourOfLastHandoverToGitHub}:00 AM a run would end too late` }
          : {};
      };
      const tested = await verifyChecks({
        cwd,
        commit,
        base: checkBase ?? base,
        upstreamMain: tips.main,
        askGitHub,
        scratch,
        migrationParents: [checkBase ?? base, base, tips.main],
        // `checkBase` is where the changed-file checks start; hosts run the newest main merged.
        rollback: base,
        nukoMain: base,
      });
      if (git(cwd, "rev-parse", "HEAD") !== commit || git(cwd, "status", "--porcelain") !== "")
        throw new Error("The worktree changed during verification.");
      prepared.verdict = {
        commit,
        tree,
        passed: true,
        rollbackChecked: true,
        regressionChecked: true,
        hand,
        tested,
      };
      save(prepared);
      verifying = false;
      note(`Verified tree ${tree}.`);
      if (hand) note(`Hand-resolved paths that need a Codex review: ${JSON.stringify(hand.paths)}`);
      console.log(`Verified tree ${tree}.`);
    }

    /** Merges a Nuko main that moved during verification into the merge, and verifies again. */
    async function absorb(prepared: Prepared, main: string, moves: number) {
      // An agent can resolve the merge or fix a check and publish again, so only the fallback
      // records a failure here.
      terminal = action === "fallback";
      step("Check for running threads");
      idle();
      note(`Nuko main moved from ${prepared.base} to ${main}. Merging it and verifying again.`);
      prepared.checkBase ??= prepared.base;
      prepared.base = main;
      prepared.mainMoves = moves;
      prepared.verdict = null;
      save(prepared);
      const conflicts = await merge(prepared);
      if (conflicts.length > 0) return { conflicts };
      await verify(prepared);
      terminal = true;
      return { commit: prepared.verdict!.commit };
    }

    /**
     * Refuses a verified commit whose hand-resolved paths have no recorded Codex review of their
     * current contents, or one that left blockers open. The agent can review and publish again.
     */
    function checkReview(prepared: Prepared) {
      const hand = prepared.verdict?.hand;
      const refusal = reviewRefusal(hand, prepared.review);
      if (refusal) {
        terminal = false;
        unreviewed = true;
        throw new Error(refusal);
      }
      result.handResolved = hand?.paths;
      result.review = hand ? prepared.review : undefined;
      if (hand && prepared.review) {
        const { verdict, round, blockers, shoulds, provider, model, effort } = prepared.review;
        note(
          `Codex review of ${hand.paths.length} hand-resolved paths: ${verdict} in round ${round}, ${blockers} blockers and ${shoulds} shoulds open (${provider} ${model}, ${effort} effort).`,
        );
      }
    }

    /** Shows the hand-resolved paths of the verified merge, or records the agent's review of them. */
    function review(prepared: Prepared) {
      const { cwd, verdict } = prepared;
      if (!verdict?.passed) throw new Error("Run verify first: Codex reviews the verified merge.");
      if (
        git(cwd, "rev-parse", "HEAD") !== verdict.commit ||
        git(cwd, "status", "--porcelain") !== ""
      )
        throw new Error("The worktree changed after verification. Run verify again.");
      const { hand } = verdict;
      if (values.verdict === undefined) {
        console.log(
          JSON.stringify(
            {
              worktree: cwd,
              commit: verdict.commit,
              needsReview: reviewRefusal(hand, prepared.review) !== undefined,
              // Pass both to `review --verdict`, so the record names the listing Codex saw.
              fingerprint: hand?.fingerprint ?? null,
              // Diff each path at `commit` against each commit in `against`.
              paths: (prepared.handResolved ?? []).map(({ path, against }) => ({ path, against })),
              review: prepared.review ?? null,
            },
            null,
            2,
          ),
        );
        return;
      }
      if (!hand) throw new Error("No path was resolved by hand, so nothing needs a review.");
      // The round must be the one Codex ran on this listing: same paths, same contents.
      if (values.fingerprint !== hand.fingerprint)
        throw new Error(
          `The hand-resolved paths changed after the listing Codex reviewed. Have Codex review the current listing (fingerprint ${hand.fingerprint}), then record that round.`,
        );
      const reviewed = run(cwd, "git", [
        "rev-parse",
        "--verify",
        "--quiet",
        `${String(values.commit)}^{commit}`,
      ]);
      if (
        reviewed.status !== 0 ||
        handResolvedAt(prepared, reviewed.stdout.trim())?.fingerprint !== hand.fingerprint
      )
        throw new Error(`Give --commit, the verified commit Codex reviewed (${verdict.commit}).`);
      prepared.review = parseReview(
        { ...values, commit: reviewed.stdout.trim() },
        hand.fingerprint,
        new Date().toISOString(),
      );
      save(prepared);
      const { round, blockers, shoulds, provider, model, effort, task } = prepared.review;
      const message = `Recorded the Codex review of ${hand.paths.length} hand-resolved paths: ${prepared.review.verdict} in round ${round}, ${blockers} blockers and ${shoulds} shoulds open (${provider} ${model}, ${effort} effort${task ? `, task ${task}` : ""}).`;
      note(message);
      console.log(message);
    }

    /**
     * Refuses a merge whose verify did not pass on the commit in the worktree, or ran before the
     * regression suite or the rollback check were part of it.
     */
    function assertVerified(prepared: Prepared) {
      const { verdict } = prepared;
      if (!verdict?.passed || !verdict.rollbackChecked || !verdict.regressionChecked)
        throw new Error("Verify must pass before publishing.");
      if (git(prepared.cwd, "rev-parse", "HEAD") !== verdict.commit)
        throw new Error("The worktree changed after verification. Run verify again.");
      return verdict;
    }

    function passedVerifyAsItStands(prepared: Prepared) {
      const { cwd, verdict } = prepared;
      return (
        verdict?.passed === true &&
        verdict.rollbackChecked === true &&
        verdict.regressionChecked === true &&
        git(cwd, "rev-parse", "HEAD") === verdict.commit &&
        git(cwd, "status", "--porcelain") === ""
      );
    }

    /** Publishes the verified merge; returns paths a newer Nuko main left unresolved. */
    async function publish(prepared: Prepared) {
      const { cwd, base, tips } = prepared;
      step("Check the verified tree");
      const { commit, tree } = assertVerified(prepared);
      if (
        git(cwd, "rev-parse", "HEAD") !== commit ||
        git(cwd, "rev-parse", "HEAD^{tree}") !== tree ||
        git(cwd, "status", "--porcelain") !== ""
      )
        throw new Error("The worktree changed after verification. Run verify again.");
      if (![base, tips.main].every((parent) => ancestor(cwd, parent, commit)))
        throw new Error("The verified commit does not contain Nuko main and upstream main.");
      result.commit = commit;
      checkReview(prepared);
      if (dryRun) {
        note(`Dry run verified ${tree} without publishing it.`);
        return [];
      }

      terminal = true;
      step("Publish accepted merge to Nuko main");
      assertRemote(cwd, "origin", sandbox);
      const published = await publishCatchUp({
        cwd,
        commit,
        base,
        upstreamMain: tips.main,
        night: prepared.night,
        acceptance: prepared.acceptance,
        moves: prepared.mainMoves ?? 0,
        maxMoves: maxMainMoves,
        tested: () => prepared.verdict?.tested,
        beforePush: () => {
          terminal = true;
          step("Publish accepted merge to Nuko main");
          idle();
          // A newer Nuko main merged in is pushed only once its own verify, regression suite
          // included, passed on the commit in the worktree.
          assertVerified(prepared);
          // A newer Nuko main merged into the verified commit can change the reviewed paths.
          checkReview(prepared);
        },
        absorb: (main, moves) => absorb(prepared, main, moves),
      });
      if ("conflicts" in published) return published.conflicts;
      result.commit = published.commit;
      atomicJson(NodePath.join(folder, "accepted.json"), {
        commit: published.commit,
        upstream: { main: tips.main },
        night: prepared.night,
      });
      note(`Published ${published.commit} (tree ${published.tree}).`);
      console.log(`Published ${published.commit}.`);
      return [];
    }

    const cycleLaunches = () =>
      (NodeFS.existsSync(launchFile)
        ? json<{ launches: AgentLaunch[] }>(launchFile).launches
        : []
      ).filter((launch) => launch.cycle === cycle);

    function agentAlreadyStoppedAt(cause: string) {
      if (!resumed) return false;
      const started = cycleLaunches().filter((launch) => launch.threadId && launch.cause === cause);
      return (
        causeOf(resumed.step, resumed.reason) === cause ||
        started.length >= (resumed.step === stepOfAgentWithoutFailedCommand ? 2 : 1)
      );
    }

    function handOffConflicts(conflicts: readonly string[]) {
      const cause = `Unresolved paths: ${JSON.stringify(conflicts)}`;
      if (agentAlreadyStoppedAt(cause))
        throw new Error(
          `The catch-up agent stopped without resolving ${JSON.stringify(conflicts)}`,
        );
      handOff(`${conflicts.length} unresolved paths`, cause);
    }

    /** Starts the catch-up routine's agent for a merge only it can finish. */
    function handOff(work: string, cause: string) {
      terminal = true;
      step("Hand the merge to an agent");
      if (dryRun) throw new Error("The merge needs an agent, and a dry run does not start one.");
      const launches = cycleLaunches();
      const started = launches.at(-1)?.threadId;
      const attemptFile = started && workerAttempt(started);
      const attempt =
        attemptFile && NodeFS.existsSync(attemptFile) ? json<Result>(attemptFile) : undefined;
      const next = agentStep(launches, resumed ? undefined : attempt, cycle);
      if (!next.launch) {
        const reason =
          resumed && !launches.at(-1)?.error
            ? `${launches.length} agents already worked on this cycle. The last stopped at "${resumed.step}": ${resumed.reason}`
            : next.reason;
        throw next.quiet ? new Skip(reason) : new Error(reason);
      }
      launches.push({ cycle, at: new Date().toISOString(), cause });
      atomicJson(launchFile, { launches });
      if (resumed)
        atomicJson(lastFile, {
          ...resumed,
          status: "skipped",
          reason: `Resumed after "${resumed.step}" failed. An agent continues with ${work}.`,
        });
      note(`Starting the catch-up routine's agent for ${work}.`);
      // The agent needs the maintenance lock this job holds, so it starts after the job ends.
      handoff = true;
      terminal = false;
    }

    /**
     * Hands a failed check to the agent, as a conflict is: its prompt has it rerun verify, read
     * the failure and fix the merge. Ending the cycle here left the night's catch-up to a person.
     * A skip (a running thread, a held lock) still retries on the timer.
     */
    function handOffFailedCheck(error: unknown) {
      if (error instanceof Skip || !(error instanceof Error) || result.gaveUp) return false;
      const failed = result.step ?? "verification";
      const cause = causeOf(failed, error.message);
      const leftBlockers =
        resumed !== undefined &&
        unreviewed &&
        state?.review !== undefined &&
        state.review.fingerprint === state.verdict?.hand?.fingerprint;
      if (leftBlockers || agentAlreadyStoppedAt(cause)) {
        terminal = true;
        note(`No agent started: one already stopped at this failure of "${failed}".`);
        return false;
      }
      // The same output a failed run records, so a check that passes for the agent keeps it.
      // The message first: a regression failure's message tells the agent what to fix.
      const log = commandLog(error);
      note(`${failed}: ${log === undefined ? error.message : `${error.message}\n${log}`}`);
      handOff(`the failed check "${failed}"`, cause);
      return true;
    }

    if (done && !resumed) {
      throw new Skip(
        last.status === "failed"
          ? `This cycle's catch-up already finished (failed at "${last.step}"): ${last.reason}`
          : `This cycle's catch-up already finished (${last.status}).`,
      );
    }
    const agentWork = !dryRun && ["prepare", "verify", "review", "publish"].includes(action);
    const isByHand = action === "fallback" && !dryRun && !values.scheduled;
    const holdsLease = agentWork || isByHand;
    const stopLeaseRenewal = holdsLease ? beginCatchUpLease(root, cycle, action) : undefined;
    try {
      if (action === "prepare") {
        await prepare();
        return;
      }
      if (action === "fallback") {
        result.threadId = undefined;
        const ready =
          state?.github && state.cycle === cycle
            ? { prepared: state, conflicts: [] }
            : await prepare();
        if (!ready) return;
        const { prepared, conflicts } = ready;
        terminal = true;
        if (conflicts.length > 0) {
          handOffConflicts(conflicts);
          return;
        }
        if (passedVerifyAsItStands(prepared)) note("The merge already passed verify.");
        else {
          try {
            await verify(prepared);
          } catch (error) {
            if (handOffFailedCheck(error)) return;
            throw error;
          }
        }
      }
      if (!state) throw new Error("Run prepare first.");
      result.upstream = state.tips;
      result.botPaths = state.botPaths;
      result.commit = state.base;
      if (action === "verify") {
        await verify(state);
        return;
      }
      if (action === "review") {
        review(state);
        return;
      }
      let conflicts: readonly string[];
      try {
        conflicts = await publish(state);
      } catch (error) {
        // Nuko main moved during verification and verifying the newer merge failed, or the agent's
        // hand resolutions from earlier in the cycle still need their Codex review.
        if (action === "fallback" && (verifying || unreviewed) && handOffFailedCheck(error)) return;
        throw error;
      }
      if (conflicts.length > 0) {
        if (action === "fallback") {
          handOffConflicts(conflicts);
          return;
        }
        throw new Error(
          `Nuko main moved, and merging it left unresolved paths in ${state.cwd}: ${JSON.stringify(conflicts)}. Resolve them, then run verify and publish.`,
        );
      }
      clearLease = true;
      removeWorktree(repo, state.cwd);
      NodeFS.rmSync(state.scratch, { recursive: true, force: true });
      NodeFS.unlinkSync(stateFile);
    } catch (error) {
      if (error instanceof TestedOnGitHub) throw error;
      const unplaced = error instanceof NobodyCould ? error.message : unplacedBefore;
      if (error instanceof Skip && unplaced && state) {
        state.nobodyCould = unplaced;
        save(state);
      }
      const noTimerRunLeft =
        (tried?.cycle === cycle && tried.last === true) || afterLastTimerStart();
      const isNightsAgent = agentWork && threadId !== undefined;
      if (error instanceof Skip && unplaced && noTimerRunLeft && (isNightsAgent || isByHand))
        throw giveUp(new Error(), unplaced);
      if (agentWork && terminal && !(error instanceof Skip) && noTimerRunLeft) result.gaveUp = true;
      if (!trying || !isLastTry(tries) || !(error instanceof Error)) throw error;
      const known = error.constructor === Error || error instanceof Skip;
      throw giveUp(error, known ? error.message : "See the last recorded step.");
    } finally {
      stopLeaseRenewal?.();
      if (holdsLease) endCatchUpLease(root, cycle, action, clearLease || isByHand);
    }
  },
  {
    lockWaitMs,
    beforeLock: () => {
      const now = new Date();
      const minutes = now.getHours() * 60 + now.getMinutes();
      if (values.scheduled && (minutes < 60 || minutes > hourOfLastTimerStart * 60 + 10))
        throw new Skip("The timer only runs the catch-up from 1:00 to 7:00 AM.");
      if (action === "fallback") assertCatchUpLeaseIdle(root);
    },
    record: (result) => terminal && !dryRun && result.status !== "skipped",
    observe: (result) => {
      ended = result;
      if (action === "accept") {
        // An on-demand accept exits non-zero when skipped (e.g., lock held) so callers do not
        // mistake a skipped run for an accepted commit, and never touches routine cycle state.
        if (result.status === "skipped") process.exitCode = 1;
        return;
      }
      // A routine run's skip is not recorded in last.json, so the fallback can still try; keep it
      // here so the fallback knows whether the agent it started skipped, failed, or never ran.
      // A run refused the maintenance lock ends before its task sets these.
      if (action !== "fallback") result.threadId ??= threadId;
      result.cycle ??= catchUpCycle(new Date(result.at));
      if (action === "fallback" && !dryRun && result.status === "skipped") {
        atomicJson(lastSkipFile, result);
        if (values.scheduled && afterLastTimerStart()) reportNightWithoutPlace(result);
      }
      if (
        !dryRun &&
        result.threadId &&
        (result.status === "skipped" ||
          (!terminal &&
            (result.status === "failed" ||
              (action === "prepare" && result.status === "ok" && result.commit))))
      ) {
        atomicJson(NodePath.join(folder, "attempt.json"), result);
        // Its own copy, which another routine run cannot overwrite before the timer reads it.
        atomicJson(workerAttempt(result.threadId), result);
      }
    },
  },
);

if (handoff) {
  const settle = (outcome: { threadId: string } | { error: string }) => {
    const { launches } = json<{ launches: AgentLaunch[] }>(launchFile);
    atomicJson(launchFile, {
      launches: launches.map((launch, index) =>
        index === launches.length - 1 ? { ...launch, ...outcome } : launch,
      ),
    });
  };
  try {
    const { threadId } = await startCatchUpAgent(repo, root, sandbox);
    settle({ threadId });
    console.log(`Started the catch-up agent in thread ${threadId}.`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    settle({ error: reason });
    const { tries } = json<{ tries: number }>(triesFile);
    if (ended && isLastTry(tries)) {
      const failure: Result = {
        ...ended,
        status: "failed",
        step: "Hand the merge to an agent",
        reason: stoppedReason(tries, `the catch-up routine's agent could not start: ${reason}`),
        gaveUp: true,
      };
      atomicJson(lastFile, failure);
      recordFailure(root, "catch-up", failure);
    }
    console.error(`Could not start the catch-up agent: ${reason}`);
    process.exitCode = 1;
  }
}
