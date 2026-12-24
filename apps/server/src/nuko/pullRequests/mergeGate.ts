import * as DateTime from "effect/DateTime";

import type { ReadOutcome } from "../readOutcome.ts";
import { isProtectedRsiPath } from "../rsi/guardrails.ts";
import type { ConvexSchemaSafety } from "./convexSchemaSafety.ts";
import { moneyNamesIn } from "./moneyNames.ts";
import type { LineageHold } from "../constitution/lineage.ts";
import type { ShownHold } from "../constitution/mergeHold.ts";
import { formatOwnerTime } from "../dayReview/time.ts";
import { renderOwnerText } from "../owner.ts";

/**
 * the owner's standing approval lets a worker's pull request merge without him when Codex approved it
 * at its current head, its checks and proof passed, and it touches no area only he approves. Its
 * size does not matter. Anything else waits for his Yes / No with the proof attached.
 */

export interface MergeGateFile {
  readonly path: string;
  /** Where a renamed file came from. */
  readonly previousPath?: string | undefined;
  readonly additions: number;
  readonly deletions: number;
}

/** `.github/nuko-merge.json` at the base commit. */
export interface MergePolicy {
  /** Commands the worker's proof must list as passed. */
  readonly localChecks: ReadonlyArray<string>;
  /** Check or commit status names that must have succeeded on the head; proof cannot stand in. */
  readonly requiredStatuses: ReadonlyArray<string>;
}

export type LocalChecksPolicy = ReadOutcome<MergePolicy>;

export interface VerifiedFlakeEvidence {
  readonly checkName: string;
  readonly headSha: string;
  readonly isolatedRerunsPassed: number;
  readonly isolatedRerunsTotal: number;
  readonly suiteFileCount: number;
}

/** Server-attested task-lineage merge grant resolved from the owner's originating turn / worker bundle. */
export type MergeTaskGrant =
  | {
      readonly kind: "owner";
      readonly allowedBaseBranches?: ReadonlyArray<string> | undefined;
      readonly grantedAtMs?: number | undefined;
    }
  | {
      readonly kind: "pull_request";
      readonly allowedBaseBranches?: ReadonlyArray<string> | undefined;
      readonly named: ReadonlyArray<OwnerOnlyEffect>;
    }
  | { readonly kind: "chief" }
  | { readonly kind: "bugfix" }
  | { readonly kind: "unrequested"; readonly botStarted?: true | undefined }
  | {
      readonly kind: "withheld";
      readonly grantedAtMs?: number | undefined;
      readonly holds?: ReadonlyArray<LineageHold> | undefined;
      readonly shown?: ReadonlyArray<ShownHold> | undefined;
    };

export const OWNER_ONLY_EFFECTS = [
  "charges_or_refunds_real_money",
  "changes_what_people_pay",
  "turns_payments_or_giving_on_or_off",
  "deletes_data",
  "spends_new_money",
  "changes_accounts_or_who_has_access",
] as const;
export type OwnerOnlyEffect = (typeof OWNER_ONLY_EFFECTS)[number];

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
  readonly checks: ReadonlyArray<{
    readonly name: string;
    readonly outcome: string;
    readonly createdAt?: string;
  }>;
  readonly baseChangedAt?: string;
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
   * The base policy's local checks and required statuses, regardless of CI. An unreadable policy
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
  /** Fail-closed clearance for a single verified CI flake in a >=500-file suite (>=3/3 reruns). */
  readonly verifiedFlake?: VerifiedFlakeEvidence | undefined;
  /** Server-attested merge grant from the originating the owner task lineage, when known. */
  readonly taskGrant?: MergeTaskGrant | undefined;
  /** Verified screenshot/recording URLs extracted directly from the GitHub pull request body. */
  readonly bodyVisualProofs?: ReadonlyArray<string> | undefined;
  /** Pinned base-vs-head safety classification when convex/schema.ts is modified. */
  readonly convexSchemaSafety?: ConvexSchemaSafety | undefined;
  readonly ownerOnlyEffects?: ReadonlyArray<OwnerOnlyEffect | "none"> | undefined;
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
  /** Why it waits for the owner; empty when it may merge. */
  readonly reasons: ReadonlyArray<string>;
  readonly toFix?: ReadonlyArray<string>;
  /** Changed files that touch an area only the owner approves. */
  readonly sensitive: ReadonlyArray<{ readonly path: string; readonly area: string }>;
  readonly released?: ReadonlyArray<string>;
}

type Area =
  | "auth"
  | "billing"
  | "DNS"
  | "database schema"
  | "production config"
  | "keys"
  | "safety controls";

// Explicit files first: CI, env files, unit files, deploy and app build settings, schema files.
const AREA_FILES: ReadonlyArray<{ readonly area: Area; readonly pattern: RegExp }> = [
  { area: "safety controls", pattern: /(^|\/)\.github\/nuko-merge\.json$/ },
  // CI and build automation run with the repository's secrets and publish its releases.
  { area: "production config", pattern: /(^|\/)\.(github|circleci|buildkite|gitlab-ci)(\/|\.|$)/ },
  { area: "production config", pattern: /(^|\/)\.env(\.|$)/ },
  {
    area: "keys",
    pattern:
      /\.(pem|p8|p12|pfx|key|crt|cer|der|ppk|jks|keystore|mobileprovision)$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)(?![^/]*\.pub$)[^/]*$/,
  },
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
  if (isProtectedRsiPath(path)) return "safety controls";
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

const MONEY_OR_GIVING = "money or giving";
export const PASSING = new Set(["success", "neutral", "skipped"]);
// A link or an absolute path to an image or video, not a sentence about one.
const MEDIA_PATH = /\.(png|jpe?g|gif|webp|mp4|mov|webm)$/i;
const ATTACHMENT_PATH =
  /^\/user-attachments\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A link to an image or video by its path, or an absolute path to one; not a sentence about one. */
export const nukoIsVisualProof = (reference: string) => {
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

const TEST_ONLY_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/iu;
const CI_FILE = /(^|\/)\.github\/(?:workflows|actions)\//iu;
const TLA_MODEL = /\.tla$|(?:^|\/)(?:specs?|formal)\/.*\.cfg$/iu;
const ACCEPTANCE_PROOF_SCRIPT = /^scripts\/nuko\/acceptance\/[a-z0-9_.-]+proof\.ts$/iu;
const DOCS_ONLY_FILE = /\.(?:md|rst)$/iu;
const CONVEX_SCHEMA_FILE = /(^|\/)convex\/schema\.ts$/iu;
const ANCHORED_TEST_PROOF = /\b(?:test|tests|spec|vitest|check:changed|vp\s+test)\b/iu;
const SKIPPED_TEST_PROOF =
  /\b(?:skip(?:ped|ping)?|not\s+run|untested|n\/a|none|todo|collect(?:ed|-only)|dry[- ]?run|list[- ]?only|(?:0|no)\s+(?:tests?|specs?|files?|passed))\b/iu;
const EXECUTED_TEST_COUNT =
  /\b[1-9]\d*(?:,\d{3})*\s+(?:(?:[a-z]+\s+)?(?:tests?|specs?|files?)\s+)?(?:pass(?:ed|ing)|ran|executed)\b|\b(?:pass(?:ed|ing)|ran|executed)\s+[1-9]\d*(?:,\d{3})*\s+(?:[a-z]+\s+)?(?:tests?|specs?|files?)\b/iu;

const isAnchoredTestCheck = (check: {
  readonly name: string;
  readonly result: "passed" | "failed";
}): boolean =>
  check.result === "passed" &&
  ANCHORED_TEST_PROOF.test(check.name) &&
  !SKIPPED_TEST_PROOF.test(check.name);

const checkMentionsHeadSha = (name: string, fullHead: string): boolean => {
  if (!/^[0-9a-f]{40}$/u.test(fullHead)) return false;
  const hexTokens = [
    ...name.toLowerCase().matchAll(/(?<![0-9a-f])([0-9a-f]{7,})(?![0-9a-f])/gu),
  ].map((match) => match[1]!);
  return hexTokens.length > 0 && hexTokens.every((token) => fullHead.startsWith(token));
};

const isTestOrModel = (path: string): boolean => TEST_ONLY_FILE.test(path) || TLA_MODEL.test(path);

const sensitiveAreasFor = (path: string): ReadonlyArray<Area> => {
  const lower = path.toLowerCase();
  const areas = new Set<Area>();
  if (isProtectedRsiPath(path)) areas.add("safety controls");
  for (const file of AREA_FILES) {
    if (file.pattern.test(lower)) areas.add(file.area);
  }
  const segments = path.split("/");
  const dirs = segments.slice(0, -1).map((dir) => dir.toLowerCase());
  const words = nameWords(segments.at(-1) ?? "");
  for (const area of AREA_NAMES) {
    if (dirs.some((dir) => area.dirs.has(dir)) || words.some((word) => area.words.has(word))) {
      areas.add(area.area);
    }
  }
  if (isTestOrModel(path)) {
    areas.delete("auth");
    areas.delete("billing");
  }
  return [...areas];
};

const isTestOnlyMigrationPath = (path: string): boolean => {
  if (!TEST_ONLY_FILE.test(path) && !ACCEPTANCE_PROOF_SCRIPT.test(path)) return false;
  if (isProtectedRsiPath(path)) return false;
  const lower = path.toLowerCase();
  if (AREA_FILES.some(({ pattern }) => pattern.test(lower))) return false;
  return sensitiveAreasFor(path).every((area) => area === "database schema");
};

const isTestOnlyMigrationFile = (file: MergeGateFile): boolean => {
  const paths = [file.path, file.previousPath].filter(
    (value): value is string => value !== undefined && value !== "",
  );
  return paths.length > 0 && paths.every(isTestOnlyMigrationPath);
};

const isDocsOnlyFile = (file: MergeGateFile): boolean => {
  const paths = [file.path, file.previousPath].filter(
    (value): value is string => value !== undefined && value !== "",
  );
  return (
    paths.length > 0 &&
    paths.every((path) => DOCS_ONLY_FILE.test(path) && nukoSensitiveArea(path) === null)
  );
};

const UI_FILE = /\.(tsx|jsx|mdx|css|scss|sass|less|html|vue|svelte|swift|kt|storyboard)$/i;
const TEST_UI_FILE = /(?:\.(?:test|spec)|(?:Test|Tests))\.(?:[cm]?[jt]sx?|swift|kt)$/u;
const isUiFile = (path: string): boolean => UI_FILE.test(path) && !TEST_UI_FILE.test(path);

export const WAITING = new Set([
  "pending",
  "expected",
  "queued",
  "in_progress",
  "waiting",
  "requested",
]);

/** A required status on the head: success only when every check or status by that name succeeded. */
const requiredStatusState = (
  { checks, baseChangedAt = "" }: Pick<MergeGateInput, "checks" | "baseChangedAt">,
  name: string,
): string => {
  const named = checks.filter((check) => check.name === name);
  const outcomes = named
    .filter(({ createdAt = "" }) => baseChangedAt === "" || createdAt > baseChangedAt)
    .map((check) => check.outcome.toLowerCase());
  if (outcomes.length === 0)
    return named.length === 0
      ? "missing"
      : "from before the base branch changed (close and reopen the pull request to run it again)";
  if (outcomes.every((outcome) => outcome === "success")) return "success";
  return outcomes.find((outcome) => outcome !== "success" && !WAITING.has(outcome)) ?? "pending";
};

export const holdReason = ({ atMs, chat, words, private: isPrivate }: ShownHold): string => {
  const at = `on ${formatOwnerTime(DateTime.formatIso(DateTime.makeUnsafe(atMs)))}`;
  if (isPrivate === true)
    return renderOwnerText(`{{They}} wrote that ${at}, in a private message.`);
  if (words === undefined)
    return renderOwnerText(`{{They}} wrote that ${at}, in a message Nuko could not read back.`);
  const where = chat === undefined ? at : `${at}, in the chat with ${chat}`;
  return words.card === undefined
    ? `${renderOwnerText("{{They}} wrote")} ${where}: "${words.said}"`
    : `${renderOwnerText("{{They}} answered a card")} ${where}: "${words.card}" with "${words.said}"`;
};

const requiredStatusLabel = (name: string) =>
  name === "nuko/regression-suite" ? "The regression suite" : "A required status";

const requiredStatusFix = (name: string) =>
  name === "nuko/regression-suite"
    ? " Run `vp run nuko:regression -- --post-status <full head SHA>` on a clean checkout of the head, then check again."
    : "";

export const nukoMergeGate = (input: MergeGateInput): MergeGateResult => {
  const reasons: string[] = [];
  const toFix: string[] = [];
  const fix = (reason: string) => {
    reasons.push(reason);
    toFix.push(reason);
  };
  if (input.state.toLowerCase() !== "open") {
    reasons.push(`The pull request is ${input.state.toLowerCase()}.`);
  }
  if (input.isDraft) fix("The pull request is a draft.");
  if (input.mergeable.toUpperCase() !== "MERGEABLE") {
    fix(
      input.mergeable.toUpperCase() === "CONFLICTING"
        ? "It has merge conflicts."
        : "GitHub has not confirmed it merges cleanly yet.",
    );
  }
  if (input.taskGrant?.kind === "unrequested") {
    reasons.push(
      renderOwnerText(
        "{{Owner}} did not ask for this work, so merging waits for {{their}} Yes / No.",
      ),
    );
  }
  if (input.taskGrant?.kind === "withheld") {
    reasons.push(
      [
        renderOwnerText(
          "{{Owner}} asked not to merge this automatically, so it waits for {{their}} Yes / No.",
        ),
        ...(input.taskGrant.shown ?? []).map(holdReason),
      ].join(" "),
    );
  }
  if (!input.codexApproved) fix("The Codex review has not approved it.");
  // A base moved since the review (a stacked pull request retargeted) brings changes nobody reviewed.
  // GitHub's merge pins the head commit but not the base, so only the default branch—or a release/hotfix
  // branch explicitly targeted in the owner's granted task lineage—qualifies.
  const approvedPullRequest = input.taskGrant?.kind === "pull_request";
  const byOwner = input.taskGrant?.kind === "owner" || input.taskGrant?.kind === "pull_request";
  const grantedBaseBranch =
    (input.taskGrant?.kind === "owner" || input.taskGrant?.kind === "pull_request") &&
    input.baseRef !== "" &&
    (input.taskGrant.allowedBaseBranches ?? []).includes(input.baseRef);
  if (!grantedBaseBranch && (input.defaultBranch === "" || input.baseRef !== input.defaultBranch)) {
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
    fix(
      `Codex reviewed it against ${input.reviewedBase || "no branch"}, but it now merges into ${input.baseRef || "an unknown branch"}.`,
    );
  }
  if (input.headSha === "" || input.reviewedSha.toLowerCase() !== input.headSha.toLowerCase()) {
    fix(
      `Codex reviewed ${input.reviewedSha.slice(0, 12) || "no commit"}, but the pull request is at ${input.headSha.slice(0, 12) || "an unknown commit"}.`,
    );
  }
  if (input.openBlockers > 0) {
    fix(`${input.openBlockers} blocker finding(s) are still open.`);
  }
  // Should findings get one fix round; round 2 only verifies, so what it leaves open never holds a
  // merge.
  if (input.openShould > 0 && input.reviewRound < 2) {
    fix(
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
    const missing = input.localChecksPolicy.value.localChecks.filter(
      (name) => !passed.has(name.trim()),
    );
    if (missing.length > 0) {
      fix(`These required local checks did not pass: ${missing.join(", ")}.`);
    }
    // Only GitHub's own record of the head counts, with or without CI; the proof cannot stand in.
    const head = input.headSha.slice(0, 12) || "an unknown commit";
    for (const name of input.localChecksPolicy.value.requiredStatuses) {
      const state = requiredStatusState(input, name);
      if (state !== "success")
        fix(
          `${requiredStatusLabel(name)} has not passed on ${head}: ${name} is ${state}.${requiredStatusFix(name)}`,
        );
    }
  }
  const fullHead = input.headSha.trim().toLowerCase();
  const hasAnchoredTestProof = input.proof.checks.some(isAnchoredTestCheck);
  const hasHeadPinnedTestProof = input.proof.checks.some(
    (check) =>
      isAnchoredTestCheck(check) &&
      EXECUTED_TEST_COUNT.test(check.name) &&
      checkMentionsHeadSha(check.name, fullHead),
  );
  const allDocsOnly = input.files.length > 0 && input.files.every(isDocsOnlyFile);
  if (input.repositoryHasCi === false) {
    if (input.localChecksPolicy._tag === "absent") {
      const grantedNoCiSafe = byOwner && (allDocsOnly || hasHeadPinnedTestProof);
      if (!grantedNoCiSafe) {
        reasons.push(
          "The repository has no CI and no .github/nuko-merge.json naming the local checks that stand in for it.",
        );
      }
    }
  } else if (!input.checks.some((check) => check.outcome.toLowerCase() === "success")) {
    // A neutral or skipped check alone shows nothing ran, so it cannot stand in for CI.
    fix(
      input.repositoryHasCi === true
        ? "The repository runs CI, but no check has passed on this commit yet."
        : "Whether the repository runs CI could not be read, and no check has reported.",
    );
  }
  const TERMINAL_FLAKE_FAILURES = new Set(["failure", "timed_out"]);
  const failing = input.checks.filter((check) => !PASSING.has(check.outcome.toLowerCase()));
  const failed = input.proof.checks.filter((check) => check.result !== "passed");
  const flake = input.verifiedFlake;
  const flakeName = flake?.checkName.trim().toLowerCase() ?? "";
  const hasPassingRerunProof =
    flakeName !== "" &&
    /^[0-9a-f]{40}$/u.test(fullHead) &&
    input.proof.checks.some((check) => {
      if (check.result !== "passed") return false;
      const lower = check.name.trim().toLowerCase();
      if (!lower.startsWith(flakeName)) return false;
      const rest = lower.slice(flakeName.length);
      if (
        !/^(?:\s*[:–—-]\s*|\s+)(?:isolated\s+)?(?:reruns?|retries|retry|isolated\s+runs?)\b/iu.test(
          rest,
        )
      ) {
        return false;
      }
      const hexTokens = [...rest.matchAll(/(?<![0-9a-f])([0-9a-f]{7,})(?![0-9a-f])/gu)].map(
        (match) => match[1]!,
      );
      return hexTokens.length > 0 && hexTokens.every((token) => fullHead.startsWith(token));
    });
  const flakeCleared =
    flake !== undefined &&
    flakeName !== "" &&
    input.headSha !== "" &&
    flake.headSha.toLowerCase() === input.headSha.toLowerCase() &&
    flake.suiteFileCount >= 500 &&
    flake.isolatedRerunsTotal >= 3 &&
    flake.isolatedRerunsPassed === flake.isolatedRerunsTotal &&
    failing.length === 1 &&
    TERMINAL_FLAKE_FAILURES.has(failing[0]!.outcome.toLowerCase()) &&
    failing[0]!.name.trim().toLowerCase() === flakeName &&
    failed.length === 1 &&
    failed[0]!.name.trim().toLowerCase() === flakeName &&
    hasPassingRerunProof &&
    input.checks.some(
      (check) =>
        check.outcome.toLowerCase() === "success" && check.name.trim().toLowerCase() !== flakeName,
    );

  if (failing.length > 0 && !flakeCleared) {
    const listed = (some: typeof failing) =>
      `Checks not passed: ${some.map((check) => `${check.name} (${check.outcome.toLowerCase()})`).join(", ")}.`;
    const needsAPerson = failing.filter(
      (check) => check.outcome.toLowerCase() === "action_required",
    );
    const fixable = failing.filter((check) => !needsAPerson.includes(check));
    if (fixable.length > 0) fix(listed(fixable));
    if (needsAPerson.length > 0) reasons.push(listed(needsAPerson));
  }
  if (input.changedFiles > input.files.length) {
    reasons.push(`GitHub listed ${input.files.length} of its ${input.changedFiles} files.`);
  }
  // A rename is checked at both ends, so moving a migration out of its folder still counts.
  const namesMoney = (path: string) => !isTestOrModel(path) && moneyNamesIn(path) > 0;
  const touched = input.files.flatMap((file) => {
    const paths = [file.path, file.previousPath ?? ""].filter((path) => path !== "");
    if (!paths.some(namesMoney)) {
      if (hasAnchoredTestProof && isTestOnlyMigrationFile(file)) return [];
      if (
        file.previousPath === undefined &&
        CONVEX_SCHEMA_FILE.test(file.path) &&
        input.convexSchemaSafety === "comment_only"
      ) {
        return [];
      }
    }
    return paths.flatMap((path) => {
      const area = sensitiveAreasFor(path)[0] ?? (namesMoney(path) ? MONEY_OR_GIVING : null);
      return area === null ? [] : [{ path, area }];
    });
  });
  const approvedJob = input.taskGrant?.kind === "owner";
  const schemaOnlyAdds = !["unsafe", undefined].includes(input.convexSchemaSafety);
  const staysWithOwner = ({ path }: { readonly path: string }) =>
    sensitiveAreasFor(path).some((area) => area === "keys" || area === "safety controls") ||
    CI_FILE.test(path) ||
    (CONVEX_SCHEMA_FILE.test(path) && !schemaOnlyAdds);
  const sensitive = approvedPullRequest
    ? []
    : approvedJob
      ? touched.filter(staysWithOwner)
      : touched;
  const released = [
    ...new Set(touched.filter((file) => !sensitive.includes(file)).map((file) => file.area)),
  ];
  const stated = input.ownerOnlyEffects ?? [];
  const named = input.taskGrant?.kind === "pull_request" ? input.taskGrant.named : [];
  const effects = OWNER_ONLY_EFFECTS.filter(
    (effect) => stated.includes(effect) && !named.includes(effect),
  );
  if (effects.length > 0) {
    const does = effects.map((effect) => effect.replaceAll("_", " ")).join(", ");
    reasons.push(
      renderOwnerText(
        approvedPullRequest
          ? `The Bot says it ${does}, and the question {{owner}} said yes to did not say so. Ask again with "It ${does}." in the question.`
          : `The Bot says it ${does}, so {{owner}} decides.`,
      ),
    );
  } else if (byOwner && stated.length === 0) {
    fix(
      renderOwnerText(
        `Pass ownerOnlyEffects: what it does that only {{owner}} decides, or ["none"]. Go by the worker's report, and read the diff only when the report leaves it open.`,
      ),
    );
  }
  if (sensitive.length > 0) {
    const areas = [...new Set(sensitive.map((file) => file.area))];
    reasons.push(
      `It touches ${areas.join(", ")}: ${sensitive.map((file) => file.path).join(", ")}.${
        input.taskGrant?.kind === "bugfix"
          ? renderOwnerText(" A bug fix that touches these still waits for {{owner}}.")
          : input.taskGrant?.kind === "owner"
            ? renderOwnerText(
                " {{Owner's}} yes to the job does not cover these files, so {{they}} {{verb:decides|decide}}. This is not an error: do not look for a way around it.",
              )
            : ""
      }`,
    );
  }
  if (input.proof.checks.length === 0) fix("The proof lists no tests or checks that ran.");
  if (failed.length > 0 && !flakeCleared) {
    fix(`The proof lists failed checks: ${failed.map((check) => check.name).join(", ")}.`);
  }
  const touchesMdx = input.files.some(
    (file) =>
      /\.mdx$/iu.test(file.path) ||
      (file.previousPath !== undefined && /\.mdx$/iu.test(file.previousPath)),
  );
  if (touchesMdx && !hasAnchoredTestProof) {
    fix("It changes an executable MDX page, but the proof lists no passing test run.");
  }
  const visualProofs = [...input.proof.screenshots, ...(input.bodyVisualProofs ?? [])];
  if (
    input.files.some(
      (file) =>
        isUiFile(file.path) || (file.previousPath !== undefined && isUiFile(file.previousPath)),
    ) &&
    !visualProofs.some(nukoIsVisualProof)
  ) {
    fix("It changes what people see, but the proof has no screenshot or recording.");
  }
  return {
    autoMerge: reasons.length === 0,
    reasons,
    ...(toFix.length === 0 ? {} : { toFix }),
    sensitive,
    ...(released.length === 0 ? {} : { released }),
  };
};
