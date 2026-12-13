import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";

/**
 * Plain-English approval rules: a tier between "the Bot decides" and "the owner decides". They apply
 * only to an action the server already lets the Bot decide. An Ask-first rule hands it to the owner;
 * an Allow rule approves it without the Bot. Ask-first wins, and any doubt means ask.
 */
export const NUKO_APPROVAL_RULES_MAX = 30;
export const NUKO_APPROVAL_RULE_TEXT_MAX_CHARS = 300;
/** Approvals that ran out of time, kept for the Bot's chat until the owner dismisses them. */
export const NUKO_APPROVAL_LAPSES_MAX = 10;

const OneLine = Schema.isPattern(/^[^\r\n\u0085\u2028\u2029]*$/u, {
  message: "Keep a rule on one line.",
});

export const NukoApprovalRuleId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type NukoApprovalRuleId = typeof NukoApprovalRuleId.Type;
export const NukoApprovalRuleText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(NUKO_APPROVAL_RULE_TEXT_MAX_CHARS),
  OneLine,
);
/** `allow`: approve without asking. `ask`: always hand to the owner first. */
export const NukoApprovalRuleKind = Schema.Literals(["allow", "ask"]);
export type NukoApprovalRuleKind = typeof NukoApprovalRuleKind.Type;

export const NukoApprovalRule = Schema.Struct({
  id: NukoApprovalRuleId,
  kind: NukoApprovalRuleKind,
  text: NukoApprovalRuleText,
  createdAt: IsoDateTime,
});
export type NukoApprovalRule = typeof NukoApprovalRule.Type;

export const NukoApprovalRuleChange = Schema.Struct({
  id: NukoApprovalRuleId,
  kind: Schema.optional(NukoApprovalRuleKind),
  text: Schema.optional(NukoApprovalRuleText),
});
export type NukoApprovalRuleChange = typeof NukoApprovalRuleChange.Type;

/** A worker's approval that nobody answered before it lapsed. Only the server adds one. */
export const NukoApprovalLapse = Schema.Struct({
  environmentId: Schema.optional(EnvironmentId),
  threadId: ThreadId,
  requestId: RuntimeRequestId,
  /** The worker's title when it lapsed. */
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  at: IsoDateTime,
});
export type NukoApprovalLapse = typeof NukoApprovalLapse.Type;

export const NukoApprovalRulesFields = {
  approvalRules: Schema.optional(
    Schema.Array(NukoApprovalRule).check(Schema.isMaxLength(NUKO_APPROVAL_RULES_MAX)),
  ),
  approvalLapses: Schema.optional(
    Schema.Array(NukoApprovalLapse).check(Schema.isMaxLength(NUKO_APPROVAL_LAPSES_MAX)),
  ),
};

export const NukoApprovalRulesUpdateFields = {
  /** Only from the Bot's page, by a device that can change settings. */
  addApprovalRule: Schema.optional(NukoApprovalRule),
  changeApprovalRule: Schema.optional(NukoApprovalRuleChange),
  removeApprovalRule: Schema.optional(NukoApprovalRuleId),
  /** Only the server sets it, when a worker's approval lapses unanswered. */
  addApprovalLapse: Schema.optional(NukoApprovalLapse),
  /** Clears one lapse notice; anyone who can operate the Bot may. */
  removeApprovalLapse: Schema.optional(RuntimeRequestId),
};

export interface NukoApprovalRulesUpdate {
  readonly addApprovalRule?: NukoApprovalRule | undefined;
  readonly changeApprovalRule?: NukoApprovalRuleChange | undefined;
  readonly removeApprovalRule?: NukoApprovalRuleId | undefined;
  readonly addApprovalLapse?: NukoApprovalLapse | undefined;
  readonly removeApprovalLapse?: RuntimeRequestId | undefined;
}

/** Whether `update` changes the Bot's rules, which only the owner may do. */
export const nukoChangesApprovalRules = (update: NukoApprovalRulesUpdate): boolean =>
  update.addApprovalRule !== undefined ||
  update.changeApprovalRule !== undefined ||
  update.removeApprovalRule !== undefined;

/** The rules after one add, change or remove. An add over the limit or with a used id is dropped. */
export function nukoApprovalRulesAfter(
  rules: ReadonlyArray<NukoApprovalRule> | undefined,
  update: NukoApprovalRulesUpdate,
): ReadonlyArray<NukoApprovalRule> {
  let next = [...(rules ?? [])];
  if (update.removeApprovalRule !== undefined)
    next = next.filter((rule) => rule.id !== update.removeApprovalRule);
  const change = update.changeApprovalRule;
  if (change !== undefined)
    next = next.map((rule) =>
      rule.id === change.id
        ? {
            ...rule,
            ...(change.kind === undefined ? {} : { kind: change.kind }),
            ...(change.text === undefined ? {} : { text: change.text }),
          }
        : rule,
    );
  const add = update.addApprovalRule;
  if (
    add !== undefined &&
    next.length < NUKO_APPROVAL_RULES_MAX &&
    !next.some((rule) => rule.id === add.id)
  )
    next.push(add);
  return next;
}

/** The lapse notices after one add or remove; the oldest fall off past the limit. */
export function nukoApprovalLapsesAfter(
  lapses: ReadonlyArray<NukoApprovalLapse> | undefined,
  update: NukoApprovalRulesUpdate,
): ReadonlyArray<NukoApprovalLapse> {
  let next = (lapses ?? []).filter(
    (lapse) =>
      lapse.requestId !== update.removeApprovalLapse &&
      lapse.requestId !== update.addApprovalLapse?.requestId,
  );
  if (update.addApprovalLapse !== undefined) next.push(update.addApprovalLapse);
  if (next.length > NUKO_APPROVAL_LAPSES_MAX) next = next.slice(-NUKO_APPROVAL_LAPSES_MAX);
  return next;
}

/** Why a client's rule change cannot apply, or null. */
export function nukoApprovalRuleRefusal(
  rules: ReadonlyArray<NukoApprovalRule> | undefined,
  update: NukoApprovalRulesUpdate,
): string | null {
  const current = rules ?? [];
  if (update.addApprovalRule !== undefined) {
    if (current.length >= NUKO_APPROVAL_RULES_MAX)
      return `A Bot keeps at most ${NUKO_APPROVAL_RULES_MAX} approval rules. Remove one first.`;
    if (current.some((rule) => rule.id === update.addApprovalRule!.id))
      return "That approval rule exists already.";
  }
  for (const id of [update.changeApprovalRule?.id, update.removeApprovalRule]) {
    if (id !== undefined && !current.some((rule) => rule.id === id))
      return "That approval rule is gone. Reload the Bot's page.";
  }
  return null;
}

// Tools whose first plain word names what they do, so the rule names it too: `pnpm test`.
const SUBCOMMAND_TOOLS = new Set([
  "bun",
  "cargo",
  "deno",
  "docker",
  "gh",
  "git",
  "go",
  "make",
  "npm",
  "npx",
  "pnpm",
  "uv",
  "vp",
  "yarn",
]);
const COMMAND_WORD = /^[\w@./+-]+$/u;
const clipWords = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/**
 * The Allow rule "Always allow next time" adds for an approval: the program and its first plain
 * word for a command, file edits for a file change. Shown to the owner before it is saved.
 */
export function nukoAlwaysAllowRuleText(approval: {
  readonly requestKind: string;
  readonly detail?: string | undefined;
}): string {
  if (approval.requestKind === "file-change" || approval.requestKind === "file-read")
    return approval.requestKind === "file-change"
      ? "Allow file changes inside the worker's own workspace."
      : "Allow file reads inside the worker's own workspace.";
  if (approval.requestKind === "command") {
    const line = (approval.detail ?? "").split("\n")[0]?.trim() ?? "";
    const words = line.split(/\s+/u).filter((word) => word !== "");
    const program = words[0]?.split("/").at(-1);
    if (program !== undefined && COMMAND_WORD.test(program)) {
      const sub = SUBCOMMAND_TOOLS.has(program)
        ? words.slice(1).find((word) => !word.startsWith("-"))
        : undefined;
      const name =
        sub !== undefined && /^[a-z][\w:.-]*$/iu.test(sub) ? `${program} ${sub}` : program;
      return `Allow running ${clipWords(name, 60)} commands inside the worker's own workspace.`;
    }
    return "Allow commands like this one inside the worker's own workspace.";
  }
  return `Allow ${clipWords(approval.requestKind.replace(/[^\w -]/gu, ""), 40)} requests like this one.`;
}
