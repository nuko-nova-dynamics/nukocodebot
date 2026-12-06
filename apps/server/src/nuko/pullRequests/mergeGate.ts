import type { ReadOutcome } from "../readOutcome.ts";

/**
 * Julio's standing approval lets a worker's pull request merge without him only when it is low
 * risk. Anything else waits for his Yes / No with the proof attached.
 */

export const NUKO_AUTO_MERGE_MAX_LINES = 400;
export const NUKO_AUTO_MERGE_MAX_FILES = 20;

export interface MergeGateFile {
  readonly path: string;
  /** Where a renamed file came from. */
  readonly previousPath?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
}

export type LocalChecksPolicy = ReadOutcome<ReadonlyArray<string>>;

export interface MergeGateInput {
  readonly state: string;
  readonly isDraft: boolean;
  /** GitHub's MERGEABLE, CONFLICTING or UNKNOWN. */
  readonly mergeable: string;
  readonly headSha: string;
  /** The branch the pull request merges into now. */
  readonly baseRef: string;
  /** That branch's commit now, which the check after the merge compares against; "" if unread. */
  readonly baseSha: string;
  /** Every file the pull request changes, as GitHub lists them. */
  readonly files: ReadonlyArray<MergeGateFile>;
  /** GitHub's count; more than `files` holds means some files were not listed. */
  readonly changedFiles: number;
  readonly checks: ReadonlyArray<{ readonly name: string; readonly outcome: string }>;
  /**
   * The repository runs CI (Actions workflows, or any check or status on its base branch); null
   * when that could not be read.
   */
  readonly repositoryHasCi: boolean | null;
  /** The repository's default branch: only a merge there can be held to the reviewed base. */
  readonly defaultBranch: string;
  /** The base branch merges through a queue, which merges later on its own; null when unknown. */
  readonly mergeQueue: boolean | null;
  /**
   * Local checks required by the base policy, regardless of CI. An unreadable policy
   * cannot authorize a merge; without a policy, local checks alone do not suffice.
   */
  readonly localChecksPolicy: LocalChecksPolicy;
  readonly codexApproved: boolean;
  /** The commit the approving Codex round reviewed, and the branch it was compared against. */
  readonly reviewedSha: string;
  readonly reviewedBase: string;
  /** Blocker findings still open after the last review round. */
  readonly openBlockers: number;
  /** Should findings still open after the last review round. */
  readonly openShould: number;
  /** The last review round: 1 reviews the change, 2 only verifies round 1's fixes. */
  readonly reviewRound: number;
  readonly proof: MergeProof;
}

/** What the worker's report attaches, item by item, so a sentence cannot pass for a result. */
export interface MergeProof {
  /** Each test, eval or check it ran, with its result. */
  readonly checks: ReadonlyArray<{ readonly name: string; readonly result: "passed" | "failed" }>;
  /** Links or paths of before and after screenshots or recordings of the real app. */
  readonly screenshots: ReadonlyArray<string>;
  readonly urlChecked?: string | undefined;
}

export interface MergeGateResult {
  readonly autoMerge: boolean;
  /** Why it waits for Julio; empty when it may merge. */
  readonly reasons: ReadonlyArray<string>;
  /** Changed files that touch an area only Julio approves. */
  readonly sensitive: ReadonlyArray<{ readonly path: string; readonly area: string }>;
}

type Area = "auth" | "billing" | "DNS" | "database schema" | "production config";

// Explicit files first: CI, env files, unit files, deploy and app build settings, schema files.
const AREA_FILES: ReadonlyArray<{ readonly area: Area; readonly pattern: RegExp }> = [
  // CI and build automation run with the repository's secrets and publish its releases.
  { area: "production config", pattern: /(^|\/)\.(github|circleci|buildkite|gitlab-ci)(\/|\.|$)/ },
  { area: "production config", pattern: /(^|\/)\.env(\.|$)/ },
  { area: "production config", pattern: /\.(service|timer|socket)$|(^|\/)render\.ya?ml$/ },
  // An app's build, signing and update settings ship to every installed copy.
  {
    area: "production config",
    pattern:
      /(^|\/)(app\.config\.(ts|js|mjs|cjs|json)|app\.json|eas\.json|info\.plist|androidmanifest\.xml|[^/]*\.entitlements|[^/]*\.xcconfig|build\.gradle(\.kts)?)$/,
  },
  {
    area: "production config",
    pattern:
      /(^|\/)(dockerfile(\.[^/]*)?|[^/]*\.dockerfile|(docker-)?compose(\.[^/]*)?\.ya?ml|fly\.toml|vercel\.json|netlify\.toml|railway\.(json|toml)|wrangler\.(toml|json|jsonc)|procfile)$|\.tf(vars)?$/,
  },
  {
    area: "database schema",
    pattern: /\.(sql|prisma)$|(^|\/)convex\/schema\.ts$|(^|\/)drizzle\.config\.[cm]?[jt]s$/,
  },
  { area: "DNS", pattern: /\.zone$/ },
];

// Directory names, and words of a file's own name (camelCase split, so "CodexChatGptAuth.ts"
// holds "auth"). Only unambiguous words: common ones ("session", "domain", "policy", "env")
// flagged ordinary code.
const AREA_NAMES: ReadonlyArray<{
  readonly area: Area;
  readonly dirs: ReadonlySet<string>;
  readonly words: ReadonlySet<string>;
}> = [
  {
    area: "auth",
    dirs: new Set(["auth", "oauth", "authentication", "authorization", "login", "sso", "secrets"]),
    words: new Set([
      "auth",
      "oauth",
      "authn",
      "authz",
      "authorize",
      "authorization",
      "authenticate",
      "authentication",
      "login",
      "logout",
      "signin",
      "signup",
      "password",
      "passwd",
      "credential",
      "credentials",
      "secret",
      "secrets",
      "keychain",
      "sso",
      "saml",
      "jwt",
      "rbac",
      "acl",
      // Pairing grants a device access; access files decide who may read or run what.
      "pairing",
      "access",
    ]),
  },
  {
    area: "billing",
    dirs: new Set(["billing", "payment", "payments", "stripe", "revenuecat", "paddle", "storekit"]),
    words: new Set([
      "billing",
      "payment",
      "payments",
      "stripe",
      "invoice",
      "invoices",
      "revenuecat",
      "paddle",
      "storekit",
      "entitlement",
      "entitlements",
      "purchase",
      "purchases",
    ]),
  },
  {
    area: "DNS",
    dirs: new Set(["dns"]),
    words: new Set(["dns", "cname", "nameserver", "nameservers", "zonefile", "route53"]),
  },
  {
    area: "database schema",
    dirs: new Set(["migration", "migrations", "prisma", "drizzle"]),
    words: new Set(["migration", "migrations"]),
  },
  {
    area: "production config",
    dirs: new Set([
      "infra",
      "deploy",
      "deployment",
      "deployments",
      "terraform",
      "k8s",
      "kubernetes",
      "helm",
      "systemd",
      "launchd",
    ]),
    words: new Set(),
  },
];

const nameWords = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

export const nukoSensitiveArea = (path: string): Area | null => {
  const lower = path.toLowerCase();
  const file = AREA_FILES.find(({ pattern }) => pattern.test(lower));
  if (file !== undefined) return file.area;
  const segments = path.split("/");
  const dirs = segments.slice(0, -1).map((dir) => dir.toLowerCase());
  const words = nameWords(segments.at(-1) ?? "");
  return (
    AREA_NAMES.find(
      (area) =>
        dirs.some((dir) => area.dirs.has(dir)) || words.some((word) => area.words.has(word)),
    )?.area ?? null
  );
};

const PASSING = new Set(["success", "neutral", "skipped"]);
// A link or an absolute path to an image or video, not a sentence about one.
const MEDIA_PATH = /\.(png|jpe?g|gif|webp|mp4|mov|webm)$/i;
const ATTACHMENT_PATH =
  /^\/user-attachments\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A link to an image or video by its path, or an absolute path to one; not a sentence about one. */
const nukoIsVisualProof = (reference: string) => {
  const text = reference.trim();
  if (text.startsWith("/")) return !/\s/.test(text) && MEDIA_PATH.test(text);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.hostname === "") return false;
  return (
    MEDIA_PATH.test(url.pathname) ||
    (url.hostname === "github.com" && ATTACHMENT_PATH.test(url.pathname))
  );
};

const UI_FILE = /\.(tsx|jsx|css|scss|sass|less|html|vue|svelte|swift|kt|storyboard)$/i;

export const nukoMergeGate = (input: MergeGateInput): MergeGateResult => {
  const reasons: string[] = [];
  if (input.state.toLowerCase() !== "open") {
    reasons.push(`The pull request is ${input.state.toLowerCase()}.`);
  }
  if (input.isDraft) reasons.push("The pull request is a draft.");
  if (input.mergeable.toUpperCase() !== "MERGEABLE") {
    reasons.push(
      input.mergeable.toUpperCase() === "CONFLICTING"
        ? "It has merge conflicts."
        : "GitHub has not confirmed it merges cleanly yet.",
    );
  }
  if (!input.codexApproved) reasons.push("The Codex review has not approved it.");
  // A base moved since the review (a stacked pull request retargeted) brings changes nobody reviewed.
  // GitHub's merge pins the head commit but not the base, so only the default branch qualifies.
  if (input.defaultBranch === "" || input.baseRef !== input.defaultBranch) {
    reasons.push(
      `It merges into ${input.baseRef || "an unknown branch"}, not the default branch${input.defaultBranch === "" ? "" : ` ${input.defaultBranch}`}.`,
    );
  }
  if (input.mergeQueue !== false) {
    reasons.push(
      input.mergeQueue === true
        ? "Its base branch merges through a merge queue, which merges later, past this check."
        : "Whether its base branch uses a merge queue could not be read.",
    );
  }
  if (!/^[0-9a-f]{40}$/i.test(input.baseSha)) {
    reasons.push(
      "Its base branch's current commit could not be read, so the merge could not be checked afterwards.",
    );
  }
  if (input.reviewedBase !== input.baseRef) {
    reasons.push(
      `Codex reviewed it against ${input.reviewedBase || "no branch"}, but it now merges into ${input.baseRef || "an unknown branch"}.`,
    );
  }
  if (input.headSha === "" || input.reviewedSha.toLowerCase() !== input.headSha.toLowerCase()) {
    reasons.push(
      `Codex reviewed ${input.reviewedSha.slice(0, 12) || "no commit"}, but the pull request is at ${input.headSha.slice(0, 12) || "an unknown commit"}.`,
    );
  }
  if (input.openBlockers > 0) {
    reasons.push(`${input.openBlockers} blocker finding(s) are still open.`);
  }
  // Should findings get one fix round; round 2 only verifies, so what it leaves open never holds a
  // merge.
  if (input.openShould > 0 && input.reviewRound < 2) {
    reasons.push(
      `${input.openShould} should finding(s) from round ${input.reviewRound} are still open: fix them once, then have round 2 verify the fixes.`,
    );
  }
  // A policy's local checks are always required: a passing status can come from a review bot or
  // a deploy, which runs no tests, and a deploy status on the base can even make it look like CI.
  if (input.localChecksPolicy._tag === "unreadable") {
    reasons.push("Nuko could not verify .github/nuko-merge.json at the base commit.");
  } else if (input.localChecksPolicy._tag === "present") {
    const passed = new Set(
      input.proof.checks
        .filter((check) => check.result === "passed")
        .map((check) => check.name.trim()),
    );
    const missing = input.localChecksPolicy.value.filter((name) => !passed.has(name.trim()));
    if (missing.length > 0) {
      reasons.push(`These required local checks did not pass: ${missing.join(", ")}.`);
    }
  }
  if (input.repositoryHasCi === false) {
    if (input.localChecksPolicy._tag === "absent") {
      reasons.push(
        "The repository has no CI and no .github/nuko-merge.json naming the local checks that stand in for it.",
      );
    }
  } else if (!input.checks.some((check) => check.outcome.toLowerCase() === "success")) {
    // A neutral or skipped check alone shows nothing ran, so it cannot stand in for CI.
    reasons.push(
      input.repositoryHasCi === true
        ? "The repository runs CI, but no check has passed on this commit yet."
        : "Whether the repository runs CI could not be read, and no check has reported.",
    );
  }
  const failing = input.checks.filter((check) => !PASSING.has(check.outcome.toLowerCase()));
  if (failing.length > 0) {
    reasons.push(
      `Checks not passed: ${failing.map((check) => `${check.name} (${check.outcome.toLowerCase()})`).join(", ")}.`,
    );
  }
  if (input.changedFiles > input.files.length) {
    reasons.push(`GitHub listed ${input.files.length} of its ${input.changedFiles} files.`);
  }
  const lines = input.files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
  if (input.changedFiles > NUKO_AUTO_MERGE_MAX_FILES) {
    reasons.push(
      `It changes ${input.changedFiles} files (low risk is at most ${NUKO_AUTO_MERGE_MAX_FILES}).`,
    );
  }
  if (lines > NUKO_AUTO_MERGE_MAX_LINES) {
    reasons.push(`It changes ${lines} lines (low risk is at most ${NUKO_AUTO_MERGE_MAX_LINES}).`);
  }
  // A rename is checked at both ends, so moving a migration out of its folder still counts.
  const sensitive = input.files.flatMap((file) =>
    [file.path, file.previousPath].flatMap((path) => {
      if (path === undefined || path === "") return [];
      const area = nukoSensitiveArea(path);
      return area === null ? [] : [{ path, area }];
    }),
  );
  if (sensitive.length > 0) {
    const areas = [...new Set(sensitive.map((file) => file.area))];
    reasons.push(
      `It touches ${areas.join(", ")}: ${sensitive.map((file) => file.path).join(", ")}.`,
    );
  }
  if (input.proof.checks.length === 0) reasons.push("The proof lists no tests or checks that ran.");
  const failed = input.proof.checks.filter((check) => check.result !== "passed");
  if (failed.length > 0) {
    reasons.push(`The proof lists failed checks: ${failed.map((check) => check.name).join(", ")}.`);
  }
  if (
    input.files.some((file) => UI_FILE.test(file.path)) &&
    !input.proof.screenshots.some(nukoIsVisualProof)
  ) {
    reasons.push("It changes what people see, but the proof has no screenshot or recording.");
  }
  return { autoMerge: reasons.length === 0, reasons, sensitive };
};
