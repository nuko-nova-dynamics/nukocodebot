// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- Standalone maintenance tooling that runs with Node built-ins only.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { checked, git, json, maskSecrets, run } from "./maintenance.ts";
import { isRegressionTest } from "./regression-check.ts";
import {
  baselineScript,
  buildScript,
  changedTests,
  failures,
  header,
  regressionScript,
} from "./remote-verify.ts";
import {
  baseSetupScript,
  boxRepo,
  checkoutSetupScript,
  formatBasePins,
  formatCheckoutPins,
  hasUnhandledError,
  planShards,
  snapshotKey,
  timedOutFiles,
  vpBin,
  withRetry,
  type Report,
  type ShardResult,
} from "./shard-tests.ts";

export const testWorkflow = "nuko-catch-up-test.yml";
const refs = "refs/nuko-catch-up";
const verdictName = "catch-up-verdict";
const testParts = 12;
const botParts = 4;
const wholeParts = ["checks", "baseline", "build", "regression"] as const;
const hoursUntilUndecided = 3;
const hoursUntilRefIsOld = 24;
const sha = /^[0-9a-f]{40}$/;
const testFile = /\.test\.[cm]?[jt]sx?$/;
const t3TestFile = /^apps\/server\/.+\.(?:test|spec|story)\.[cm]?[jt]sx?$/;
const umask = 0o022;
const killed = 137;

export function selectTests(cwd: string, base: string) {
  const list = (...args: string[]) =>
    git(cwd, ...args)
      .split("\0")
      .filter(Boolean);
  const tracked = list("ls-files", "-z");
  const botsAndNuko = tracked.filter(
    (file) =>
      testFile.test(file) &&
      (/(?:^|\/)(?:bots?|nuko)(?:\/|[^/]*\.test\.)/i.test(file) ||
        /(?:^|\/)[^/]*Bot[^/]*\.test\./.test(file)),
  );
  if (botsAndNuko.length === 0) throw new Error("No Bot or Nuko tests were selected.");
  const changes = list("diff", "--name-only", "--no-renames", "-z", base, "--");
  const sources = new Set(
    changes.filter((file) => !testFile.test(file)).map((file) => file.replace(/\.[^.]+$/, "")),
  );
  const t3Tests = tracked.filter((file) => t3TestFile.test(file));
  const selected = new Set([
    ...changes,
    ...botsAndNuko,
    ...t3Tests,
    ...tracked.filter(
      (file) =>
        testFile.test(file) && sources.has(file.replace(/(?:\.browser)?\.test\.[^.]+$/, "")),
    ),
  ]);
  return { botsAndNuko, t3Tests, selected };
}

export type Request = {
  readonly commit: string;
  readonly tree: string;
  readonly ref: string;
  readonly base: string;
  readonly rollback: string | null;
  readonly upstreamMain: string;
  readonly nukoMain: string;
};
export type GitHubRun = {
  readonly id: number;
  readonly url: string;
  readonly commit: string;
  readonly tree: string;
  readonly ref: string;
  readonly startedAt: string;
};
export type Outcome = "passed" | "failed" | "undecided";
type Verdict = { commit: string; tree: string; outcome: Outcome; detail: string };
export type PartResult = {
  part: string;
  outcome: Outcome;
  seconds: number;
  detail: string;
  failed?: string[];
  unattributed?: boolean;
  asked?: string[];
  allowance?: string[];
};
export type Plan = {
  tests: string[][];
  bots: string[][];
  t3Tests: string[];
  selected: string[];
};

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function repositoryOf(cwd: string) {
  const origin = git(cwd, "remote", "get-url", "origin");
  const name = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(origin)?.[1];
  if (!name) throw new Error("Nuko's origin is not a GitHub repository.");
  return name;
}

const gh = (cwd: string, ...args: string[]) => checked(cwd, "gh", args, process.env, 5 * 60_000);

function dropRef(cwd: string, ref: string) {
  const dropped = run(cwd, "git", ["push", "-q", "origin", `:${ref}`]);
  return dropped.status === 0 || /remote ref does not exist/.test(dropped.stderr);
}

export const isOldRef = (ref: string, now = Date.now()) => {
  const madeAt = Number(/-(\d{13})[0-9a-f]{4}$/.exec(ref)?.[1] ?? 0);
  return now - madeAt > hoursUntilRefIsOld * 3_600_000;
};

function dropOldRefs(cwd: string) {
  for (const line of git(cwd, "ls-remote", "origin", `${refs}/*`).split("\n")) {
    const ref = line.split("\t")[1];
    if (ref && isOldRef(ref)) dropRef(cwd, ref);
  }
}

export function startOnGitHub(options: {
  readonly cwd: string;
  readonly commit: string;
  readonly base: string;
  readonly rollback: string | null;
  readonly upstreamMain: string;
  readonly nukoMain: string;
  readonly dryRun: boolean;
}): GitHubRun {
  const { cwd, commit, base, rollback, upstreamMain, nukoMain, dryRun } = options;
  const repository = repositoryOf(cwd);
  const tree = git(cwd, "rev-parse", `${commit}^{tree}`);
  const own = `${Date.now()}${NodeCrypto.randomBytes(2).toString("hex")}`;
  const ref = `${refs}/${dryRun ? "dry" : "night"}/${commit}-${own}`;
  try {
    dropOldRefs(cwd);
  } catch (error) {
    console.log(`Could not look for old test refs on GitHub: ${reasonOf(error)}`);
  }
  git(cwd, "push", "-q", "--no-follow-tags", "origin", `+${commit}:${ref}`);
  try {
    const inputs = { commit, tree, ref, base, rollback, upstream: upstreamMain, main: nukoMain };
    const started = JSON.parse(
      gh(
        cwd,
        "api",
        "--method",
        "POST",
        `repos/${repository}/actions/workflows/${testWorkflow}/dispatches`,
        "-f",
        "ref=main",
        "-F",
        "return_run_details=true",
        ...Object.entries(inputs).flatMap(([name, value]) => [
          "-f",
          `inputs[${name}]=${value ?? ""}`,
        ]),
      ),
    ) as { workflow_run_id?: number; html_url?: string };
    if (!started.workflow_run_id) throw new Error("GitHub named no run");
    return {
      id: started.workflow_run_id,
      url:
        started.html_url ??
        `https://github.com/${repository}/actions/runs/${started.workflow_run_id}`,
      commit,
      tree,
      ref,
      startedAt: new Date().toISOString(),
    };
  } catch (error) {
    dropRef(cwd, ref);
    throw error;
  }
}

export function readOnGitHub(
  cwd: string,
  asked: GitHubRun,
): { state: "waiting" | Outcome; detail: string } {
  const repository = repositoryOf(cwd);
  const hours = (Date.now() - Date.parse(asked.startedAt)) / 3_600_000;
  const late = hours > hoursUntilUndecided;
  let seen: { status?: string; conclusion?: string | null; path?: string };
  try {
    seen = JSON.parse(gh(cwd, "api", `repos/${repository}/actions/runs/${asked.id}`));
  } catch (error) {
    const detail = `GitHub could not be asked about ${asked.url}: ${reasonOf(error)}`;
    return { state: late ? "undecided" : "waiting", detail };
  }
  if (seen.status !== "completed")
    return late
      ? {
          state: "undecided",
          detail: `${asked.url} had no result after ${hoursUntilUndecided} hours`,
        }
      : { state: "waiting", detail: `GitHub is still testing ${asked.commit}: ${asked.url}` };
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-github-"));
  try {
    gh(cwd, "run", "download", String(asked.id), "-R", repository, "-n", verdictName, "-D", folder);
    const verdict = json<Verdict>(NodePath.join(folder, "verdict.json"));
    return judge(asked, seen, verdict);
  } catch (error) {
    return {
      state: "undecided",
      detail: `${asked.url} ended as ${seen.conclusion ?? "unknown"} without a readable result: ${reasonOf(error)}`,
    };
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
}

export function judge(
  asked: Pick<GitHubRun, "commit" | "tree" | "url">,
  seen: { readonly conclusion?: string | null; readonly path?: string },
  verdict: Verdict,
): { state: Outcome; detail: string } {
  const undecided = (why: string) => ({
    state: "undecided" as const,
    detail: `${asked.url} ${why}`,
  });
  if (seen.path?.split("@")[0] !== `.github/workflows/${testWorkflow}`)
    return undecided(`is a run of ${seen.path ?? "an unknown workflow"}`);
  if (verdict.commit !== asked.commit || verdict.tree !== asked.tree)
    return undecided(`tested ${verdict.commit}, not ${asked.commit}`);
  const detail = `${verdict.detail}\n${asked.url}`;
  if (verdict.outcome === "failed" && seen.conclusion === "failure")
    return { state: "failed", detail };
  if (verdict.outcome === "undecided") return { state: "undecided", detail };
  if (seen.conclusion !== "success") return undecided(`ended as ${seen.conclusion ?? "unknown"}`);
  return { state: "passed", detail };
}

export function stopOnGitHub(cwd: string, asked: GitHubRun) {
  const repository = repositoryOf(cwd);
  run(cwd, "gh", [
    "api",
    "--method",
    "POST",
    `repos/${repository}/actions/runs/${asked.id}/cancel`,
  ]);
  return dropRef(cwd, asked.ref);
}

export async function waitOnGitHub(
  cwd: string,
  asked: GitHubRun,
  note: (text: string) => void,
  pollMs = 60_000,
) {
  for (;;) {
    const seen = readOnGitHub(cwd, asked);
    if (seen.state !== "waiting") return { state: seen.state, detail: seen.detail };
    note(seen.detail);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export function decide(
  plan: Plan,
  results: readonly PartResult[],
  listed: Readonly<Record<string, unknown>>,
): { outcome: Outcome; detail: string } {
  const byPart = new Map(results.map((result) => [result.part, result]));
  const failed: string[] = [];
  const undecided: string[] = [];
  const allowance = byPart.get("baseline")?.allowance;
  const allowed = (allowance ?? []).filter((file) => !isRegressionTest(file));
  const asked = new Set(byPart.get("checks")?.asked);
  const planned = new Set(plan.tests.flat());
  const t3 = new Set(plan.t3Tests);
  const isExcused = (file: string, isBotPart: boolean) => {
    if (!allowed.includes(file)) return false;
    return isBotPart || !asked.has(file) || Object.hasOwn(listed, file);
  };
  for (const part of partsOf(plan)) {
    const result = byPart.get(part);
    if (result === undefined) undecided.push(`${part} gave no result`);
    else if (result.outcome === "undecided") undecided.push(`${part}: ${result.detail}`);
    else if (result.outcome === "failed" && result.failed === undefined)
      failed.push(`${part}: ${result.detail}`);
    else if (result.failed !== undefined) {
      const isBotPart = part.startsWith("bots-");
      const blocking = result.failed.filter(
        (file) => (isBotPart || asked.has(file) || t3.has(file)) && !isExcused(file, isBotPart),
      );
      const isUnknown = allowance === undefined && !blocking.some(isRegressionTest);
      if (result.unattributed)
        failed.push(`${part} failed outside any test file\n${result.detail}`);
      else if (blocking.length > 0)
        (isUnknown ? undecided : failed).push(`${part}: ${blocking.join(", ")}\n${result.detail}`);
    }
  }
  const notRun = [...asked].filter((file) => !planned.has(file));
  if (notRun.length > 0) failed.push(`not run: ${notRun.join(", ")}`);
  if (failed.length > 0)
    return { outcome: "failed", detail: `Checks failed on GitHub.\n${failed.join("\n\n")}` };
  if (undecided.length > 0)
    return { outcome: "undecided", detail: `GitHub could not decide: ${undecided.join("; ")}` };
  const seconds = Math.max(...results.map((result) => result.seconds));
  return {
    outcome: "passed",
    detail: `${results.length} jobs passed, the longest in ${Math.round(seconds / 60)} minutes: ${planned.size} changed-file and t3 test files, ${plan.bots.flat().length} Bot and Nuko test files, the regression suite, check:changed, and the build with database upgrade and rollback.`,
  };
}

export const partsOf = (plan: Pick<Plan, "tests" | "bots">) => [
  ...wholeParts,
  ...plan.tests.map((_, index) => `tests-${index + 1}`),
  ...plan.bots.map((_, index) => `bots-${index + 1}`),
];

export function requestFrom(env: NodeJS.ProcessEnv): Request {
  const read = (name: string) => {
    const value = env[name] ?? "";
    if (!sha.test(value)) throw new Error(`${name} must be a full commit ID.`);
    return value;
  };
  const commit = read("COMMIT");
  const ref = env.REF ?? "";
  if (!new RegExp(`^${refs}/(?:night|dry)/${commit}-[0-9]{13}[0-9a-f]{4}$`).test(ref))
    throw new Error("REF must be the catch-up ref of COMMIT.");
  return {
    commit,
    tree: read("TREE"),
    ref,
    base: read("BASE"),
    rollback: env.ROLLBACK ? read("ROLLBACK") : null,
    upstreamMain: read("UPSTREAM"),
    nukoMain: read("NUKO_MAIN"),
  };
}

const boxEnv = (node: string): NodeJS.ProcessEnv => ({
  HOME: "/data/home",
  USER: process.env.USER,
  LANG: "C.UTF-8",
  TZ: "America/New_York",
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  NODE_VERSION: node,
});

function shell(script: string, env: NodeJS.ProcessEnv, log?: string) {
  const out = log === undefined ? "inherit" : NodeFS.openSync(log, "w");
  const ran = NodeChildProcess.spawnSync("bash", ["-c", script], {
    env,
    stdio: ["ignore", out, out],
  });
  if (typeof out === "number") {
    NodeFS.closeSync(out);
    console.log(maskSecrets(NodeFS.readFileSync(log!, "utf8")));
  }
  return ran.status ?? killed;
}

function fetchCandidate(asked: Request) {
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("GITHUB_REPOSITORY is missing.");
  git(boxRepo, "fetch", "-q", "--no-tags", `https://github.com/${repository}.git`, asked.ref);
  if (git(boxRepo, "rev-parse", "FETCH_HEAD") !== asked.commit)
    throw new Error(`${asked.ref} is not ${asked.commit}.`);
  if (git(boxRepo, "rev-parse", `${asked.commit}^{tree}`) !== asked.tree)
    throw new Error(`${asked.commit} does not have the tree ${asked.tree}.`);
}

function makeFolders() {
  const user = `${process.getuid!()}:${process.getgid!()}`;
  const made = shell(
    `sudo mkdir -p /data/home /data/tmp && sudo chown ${user} /data /data/home /data/tmp`,
    process.env,
  );
  if (made !== 0) throw new Error("Could not make /data.");
}

function plan(asked: Request, file: string): Plan {
  makeFolders();
  checked("/data/home", "git", ["init", "-q", boxRepo]);
  fetchCandidate(asked);
  git(boxRepo, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", asked.commit);
  const { botsAndNuko, t3Tests, selected } = selectTests(boxRepo, asked.base);
  const tests = [...new Set([...changedTests(boxRepo, asked.base), ...t3Tests])].sort();
  const planned = {
    tests: planShards(tests, testParts, {}),
    bots: planShards(botsAndNuko, botParts, {}),
    t3Tests,
    selected: [...selected],
  };
  NodeFS.writeFileSync(file, JSON.stringify(planned));
  return planned;
}

function setUp(asked: Request, pins: { node: string; vitePlus: string }) {
  makeFolders();
  const env = boxEnv(pins.node);
  NodeFS.writeFileSync("/tmp/nuko-base-pins", formatBasePins(pins.node, pins.vitePlus));
  if (shell(baseSetupScript, env) !== 0) throw new Error("The base setup failed.");
  fetchCandidate(asked);
  NodeFS.writeFileSync(
    "/tmp/nuko-checkout-pins",
    formatCheckoutPins(pins.node, asked.commit, asked.tree),
  );
  if (shell(checkoutSetupScript, env) !== 0) throw new Error("The candidate did not install.");
  const libraries = `cd ${boxRepo} && sudo /data/home/.local/share/vite-plus/js_runtime/node/${pins.node}/bin/node apps/web/node_modules/playwright/cli.js install-deps chromium >/tmp/nuko-deps.log 2>&1 || { tail -20 /tmp/nuko-deps.log; exit 1; }`;
  if (shell(libraries, env) !== 0) throw new Error("Chromium's system libraries did not install.");
}

const askedFile = "/tmp/nuko-asked.txt";
const checksScript = (asked: Request) => `${header(umask)}
bin=node_modules/.bin
mv $bin/vp $bin/vp.nuko-real
cat > $bin/vp <<'SHIM'
#!/bin/sh
case " $* " in
  *" --passWithNoTests "*)
    if [ "$1" = test ] && [ "$2" = run ]; then printf '%s\\n' "$@" >> ${askedFile}; exit 0; fi ;;
esac
exec "$(dirname "$0")/vp.nuko-real" "$@"
SHIM
chmod +x $bin/vp
status=0
ended() {
  [ "$2" = 0 ] && return
  status=1
  if [ "$2" -ge 128 ]; then echo "  CUTOFF  $1"; elif [ "$1" != check:changed ]; then echo "  FAIL  $1"; fi
}
echo "== check:changed"
CHECK_CHANGED_TIMEOUT=3600 CI=nuko-nightly-${asked.upstreamMain} vp run check:changed ${asked.base}
ended check:changed $?
echo "== i18n:check"
vp run i18n:check
ended i18n:check $?
echo "== rebrand test"
vp test run scripts/lib/nuko/rebrand.test.ts
ended "rebrand test" $?
exit $status
`;

export const wasCutOff = (code: number, log: string) => {
  const plain = log.replace(/\u001b\[[0-9;]*m/g, "");
  const isUnfinished = /^\s+(?:TIMEOUT|CUTOFF)\s{2}/m.test(plain) && !/^\s+FAIL\s{2}/m.test(plain);
  const isSuiteCut =
    /^ {2}Vitest (?:reported \d+ of \d+ regression files|exited with (?:null|12[89]|1[3-9]\d|2\d\d))$/m.test(
      plain,
    ) && !/^(?:Failed:$| {2}file error: )/m.test(plain);
  return (
    code >= 128 ||
    isUnfinished ||
    isSuiteCut ||
    /failed \((?:SIGKILL|SIGTERM|137|143)\)/.test(plain) ||
    plain.includes("did not produce a baseline comparison report")
  );
};

const lastLines = (file: string, lines: number) =>
  maskSecrets(
    NodeFS.readFileSync(file, "utf8")
      .replace(/\u001b\[[0-9;]*m/g, "")
      .trimEnd()
      .split("\n")
      .slice(-lines)
      .join("\n"),
  );

function runWhole(
  part: string,
  asked: Request,
  planned: Plan,
  node: string,
): Omit<PartResult, "seconds"> {
  const scripts = import.meta.dirname;
  const script = {
    checks: () => checksScript(asked),
    baseline: () => baselineScript(umask, asked.upstreamMain, scripts),
    build: () => buildScript(umask, asked.base, asked.rollback, scripts),
    regression: () => regressionScript(asked.nukoMain, scripts),
  }[part as (typeof wholeParts)[number]];
  NodeFS.writeFileSync("/tmp/nuko-selected.json", JSON.stringify(planned.selected));
  const log = `/tmp/nuko-${part}.log`;
  const code = shell(script(), boxEnv(node), log);
  const passed = code === 0;
  const isCutOff = wasCutOff(code, NodeFS.readFileSync(log, "utf8"));
  return {
    part,
    outcome: passed ? "passed" : isCutOff ? "undecided" : "failed",
    detail: passed ? "passed" : lastLines(log, 60),
    ...(part === "checks"
      ? {
          asked: NodeFS.existsSync(askedFile)
            ? NodeFS.readFileSync(askedFile, "utf8")
                .split("\n")
                .filter((line) => testFile.test(line))
            : [],
        }
      : {}),
    ...(part === "baseline" && passed
      ? { allowance: json<string[]>("/tmp/nuko-allowance.json") }
      : {}),
  };
}

function runFiles(files: readonly string[], env: NodeJS.ProcessEnv, attempt: number): ShardResult {
  const reportFile = `/tmp/nuko-report-${attempt}.json`;
  const log = `/tmp/nuko-tests-${attempt}.log`;
  const began = Date.now();
  const list = `/tmp/nuko-files-${attempt}.txt`;
  NodeFS.writeFileSync(list, files.join("\n"));
  const script = `umask 022; cd ${boxRepo} && mapfile -t files < ${list} && vp test run --passWithNoTests "\${files[@]}" --reporter=default --reporter=json --outputFile.json=${reportFile}`;
  const code = shell(script, env, log);
  return {
    shard: { index: 0, files: [...files] },
    code,
    report: NodeFS.existsSync(reportFile) ? json<Report>(reportFile) : undefined,
    log: NodeFS.readFileSync(log, "utf8"),
    seconds: (Date.now() - began) / 1000,
    where: "GitHub",
  };
}

export function failureLines(report: Report, root: string) {
  return report.testResults
    .filter((suite) => suite.status !== "passed" && suite.status !== "skipped")
    .slice(0, 20)
    .flatMap((suite) => [
      `FAIL ${NodePath.relative(root, suite.name)}`,
      ...(suite.message ? [`  ${suite.message.split("\n")[0]}`] : []),
      ...suite.assertionResults
        .filter((test) => test.status === "failed")
        .slice(0, 10)
        .map((test) => `  × ${test.fullName}: ${(test.failureMessages[0] ?? "").split("\n")[0]}`),
    ])
    .map((line) => maskSecrets(line).slice(0, 400));
}

function runTests(
  part: string,
  asked: Request,
  planned: Plan,
  node: string,
): Omit<PartResult, "seconds"> {
  const [kind, number] = part.split("-");
  const files = (kind === "bots" ? planned.bots : planned.tests)[Number(number) - 1];
  if (files === undefined) throw new Error(`The plan has no ${part}.`);
  const plain = boxEnv(node);
  const env = {
    ...plain,
    PATH: `/data/home/.local/share/vite-plus/js_runtime/node/${node}/bin:${vpBin}:${plain.PATH}`,
    ...(kind === "bots" ? {} : { CI: `nuko-nightly-${asked.upstreamMain}` }),
  };
  let result = runFiles(files, env, 1);
  const timedOut =
    result.code === 1 && result.report && !hasUnhandledError(result.log)
      ? timedOutFiles(result.report, boxRepo, result.log)
      : undefined;
  if (timedOut) {
    console.log(`Running ${timedOut.length} timed-out files once more: ${timedOut.join(", ")}`);
    const again = runFiles(timedOut, env, 2);
    const isLost = !again.report || (again.code !== 0 && again.code !== 1);
    const { files: failedBefore } = failures([result], boxRepo);
    if (isLost && failedBefore.size <= timedOut.length)
      return {
        part,
        outcome: "undecided",
        detail: `the second run of ${timedOut.join(", ")} gave no result`,
      };
    if (again.report && !isLost) {
      const report = withRetry(result.report!, again.report);
      const isGreen = again.code === 0 && report.success && !hasUnhandledError(again.log);
      result = {
        ...result,
        code: isGreen ? 0 : 1,
        report,
        log: `${result.log}\n--- retry ---\n${again.log}`,
      };
    }
  }
  if (!result.report || (result.code !== 0 && result.code !== 1))
    return { part, outcome: "undecided", detail: `Vitest ended with ${result.code} and no result` };
  const { files: failed, unattributed } = failures([result], boxRepo);
  return {
    part,
    outcome: result.code === 0 ? "passed" : "failed",
    detail: failureLines(result.report, boxRepo).join("\n"),
    failed: [...failed],
    unattributed,
  };
}

export function readResults(folder: string) {
  return NodeFS.readdirSync(folder).flatMap((name) => {
    const part = name.replace(/^catch-up-result-/, "");
    const file = NodePath.join(folder, name, `${part}.json`);
    if (!NodeFS.existsSync(file)) return [];
    const result = json<PartResult>(file);
    return result.part === part ? [result] : [];
  });
}

const fetchForScripts = (asked: Request) =>
  git(import.meta.dirname, "fetch", "-q", "--no-tags", "--depth=1", "origin", asked.ref);

function main() {
  const [command, part] = process.argv.slice(2);
  const { values } = NodeUtil.parseArgs({
    args: process.argv.slice(part?.startsWith("--") === false ? 4 : 3),
    options: { plan: { type: "string" }, results: { type: "string" }, out: { type: "string" } },
  });
  const asked = requestFrom(process.env);
  if (command === "plan" && values.plan) {
    const planned = plan(asked, values.plan);
    const parts = partsOf(planned);
    console.log(
      `${parts.length} jobs: ${planned.tests.flat().length} changed-file and t3 test files, ${planned.bots.flat().length} Bot and Nuko test files`,
    );
    NodeFS.appendFileSync(process.env.GITHUB_OUTPUT!, `parts=${JSON.stringify(parts)}\n`);
    return;
  }
  if (command === "part" && part && values.plan && values.out) {
    const began = Date.now();
    const planned = json<Plan>(values.plan);
    if (!partsOf(planned).includes(part)) throw new Error(`The plan has no ${part}.`);
    const read = (file: string) =>
      checked(import.meta.dirname, "git", ["show", `${asked.commit}:${file}`]);
    const pinned = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-pins-"));
    fetchForScripts(asked);
    for (const file of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"])
      NodeFS.writeFileSync(NodePath.join(pinned, file), read(file));
    const pins = snapshotKey(pinned);
    setUp(asked, pins);
    const ran = (wholeParts as readonly string[]).includes(part)
      ? runWhole(part, asked, planned, pins.node)
      : runTests(part, asked, planned, pins.node);
    const result = { ...ran, seconds: Math.round((Date.now() - began) / 1000) };
    NodeFS.writeFileSync(values.out, JSON.stringify(result));
    console.log(`${part}: ${result.outcome} in ${result.seconds} s`);
    return;
  }
  if (command === "decide" && values.plan && values.results && values.out) {
    const results = readResults(values.results);
    fetchForScripts(asked);
    const listed = JSON.parse(
      git(import.meta.dirname, "show", `${asked.commit}:scripts/nuko/upstream-test-failures.json`),
    ) as Record<string, unknown>;
    const decided = decide(json<Plan>(values.plan), results, listed);
    const verdict: Verdict = { commit: asked.commit, tree: asked.tree, ...decided };
    NodeFS.writeFileSync(values.out, JSON.stringify(verdict));
    console.log(`${verdict.outcome}: ${verdict.detail}`);
    if (verdict.outcome !== "passed") process.exitCode = 1;
    return;
  }
  throw new Error(
    "Use plan --plan FILE, part NAME --plan FILE --out FILE, or decide --plan FILE --results DIR --out FILE.",
  );
}

if (import.meta.main) main();
