// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses HMAC-SHA256 and timingSafeEqual.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

export type AttestedRuleScope = "shared" | "bot";
export type AttestationSource = "julio_card_update" | "julio_preferences" | "julio_tombstone";

export interface AttestedRuleRecord {
  readonly ruleId: string;
  readonly scope: AttestedRuleScope;
  readonly botThreadId: ThreadId | null;
  readonly text: string;
  readonly status: "active" | "tombstoned";
  readonly attestation: AttestationSource;
  readonly tombstoneReason: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface LineageRuleEntry {
  readonly id: string;
  readonly scope: AttestedRuleScope;
  /** Only Julio sets rules in a bundle; a Bot-invented restriction never carries this origin. */
  readonly origin: "julio";
  readonly text: string;
}

export interface LineageTombstoneEntry {
  readonly id: string;
  readonly text: string;
  readonly reason: string;
}

export interface LineageBundlePayload {
  readonly version: 1;
  readonly rootBotThreadId: ThreadId;
  readonly rootBotName: string;
  readonly parentThreadId: ThreadId;
  readonly hop: number;
  readonly rules: ReadonlyArray<LineageRuleEntry>;
  readonly tombstones: ReadonlyArray<LineageTombstoneEntry>;
}

export interface SignedLineageBundle {
  readonly payload: LineageBundlePayload;
  readonly signature: string;
}

type PeerLineageTool = "t3_thread_launch" | "delegate_task" | "t3_thread_send";

export interface PeerLineageBinding {
  readonly senderEnvironmentId: EnvironmentId;
  readonly senderThreadId: ThreadId;
  readonly tool: PeerLineageTool;
  readonly clientRequestId: string;
  readonly issuedAtMs: number;
}

export interface VerifiedPeerLineageBundle {
  readonly payload: LineageBundlePayload;
  readonly binding: PeerLineageBinding;
  readonly signature: string;
}

export const BOT_AUTHORITY_HEADER = "[Julio's Attested Rules: Highest Authority]";
export const BOT_AUTHORITY_FOOTER = "[End of Julio's Attested Rules]";
export const WORKER_LINEAGE_HEADER_PREFIX = "[Nuko Inherited Owner Rules: Signed Lineage Bundle";
const WORKER_LINEAGE_FOOTER = "[End of Inherited Owner Rules]";
export const PEER_RULE_BUNDLE_HEADER = "x-nuko-rule-bundle";

export const MAX_BUNDLE_RULES = 80;
export const MAX_BUNDLE_TOMBSTONES = 25;
export const MAX_LINEAGE_HOP = 32;
const MAX_ENTRY_CHARS = 600;
/** Well under Node's 16 KiB total header limit, so the other headers still fit. */
export const MAX_PEER_BUNDLE_HEADER_CHARS = 8_192;
export const PEER_BUNDLE_MAX_AGE_MS = 5 * 60_000;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const PEER_KEY_DOMAIN = "nuko-peer-rule-bundle-v1:";
const PEER_TOOLS: ReadonlyArray<string> = ["t3_thread_launch", "delegate_task", "t3_thread_send"];

export const isPeerLineageTool = (tool: string): tool is PeerLineageTool =>
  PEER_TOOLS.includes(tool);

/** The comparison key for a rule line: bullet stripped, whitespace collapsed, case kept. */
export const ruleKey = (text: string): string =>
  text
    .trim()
    .replace(/^[-*•]\s+/u, "")
    .replace(/\s+/gu, " ");

/** A preferences.md line that states a rule (not blank, a heading, or a horizontal rule). */
export const isRuleLine = (line: string): boolean => {
  const trimmed = line.trim();
  return !/^#{1,6}\s/u.test(trimmed) && !/^[-*_]{3,}$/u.test(trimmed) && ruleKey(trimmed) !== "";
};

/** Content-addressed id so repeated saves upsert the same row. */
export const ruleIdFor = (
  scope: AttestedRuleScope,
  botThreadId: ThreadId | null,
  text: string,
): string =>
  NodeCrypto.createHash("sha256")
    .update(`${scope}\0${scope === "bot" ? (botThreadId ?? "") : ""}\0${ruleKey(text)}`)
    .digest("hex")
    .slice(0, 16);

const clip = (text: string): string => {
  const trimmed = text.trim();
  return trimmed.length <= MAX_ENTRY_CHARS ? trimmed : `${trimmed.slice(0, MAX_ENTRY_CHARS - 1)}…`;
};

export const clipRuleEntry = clip;

export const extractPreferenceRules = (
  botThreadId: ThreadId,
  preferencesText: string,
): ReadonlyArray<LineageRuleEntry> => {
  const byId = new Map<string, LineageRuleEntry>();
  for (const line of preferencesText.split(/\r?\n/u)) {
    if (!isRuleLine(line)) continue;
    const text = clipRuleEntry(ruleKey(line));
    const id = ruleIdFor("bot", botThreadId, text);
    if (!byId.has(id)) byId.set(id, { id, scope: "bot", origin: "julio", text });
  }
  return [...byId.values()].slice(0, MAX_BUNDLE_RULES);
};

const byId = <T extends { readonly id: string }>(entries: ReadonlyArray<T>): ReadonlyArray<T> =>
  entries.toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

const normalizePayload = (payload: LineageBundlePayload): LineageBundlePayload => ({
  version: 1,
  rootBotThreadId: payload.rootBotThreadId,
  rootBotName: payload.rootBotName.trim().slice(0, 200),
  parentThreadId: payload.parentThreadId,
  hop: Math.min(Math.max(1, payload.hop), MAX_LINEAGE_HOP),
  rules: byId(payload.rules.slice(0, MAX_BUNDLE_RULES)).map(({ id, scope, text }) => ({
    id,
    scope,
    origin: "julio" as const,
    text,
  })),
  tombstones: byId(payload.tombstones.slice(0, MAX_BUNDLE_TOMBSTONES)).map(
    ({ id, text, reason }) => ({ id, text, reason }),
  ),
});

const hmacHex = (key: Buffer | string, body: string): string =>
  NodeCrypto.createHmac("sha256", key).update(body).digest("hex");

const hexEqual = (expectedHex: string, actualHex: string): boolean =>
  SHA256_HEX.test(expectedHex) &&
  SHA256_HEX.test(actualHex) &&
  NodeCrypto.timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(actualHex, "hex"));

/** Signs a normalized lineage bundle with the server-held HMAC-SHA256 key. */
export const signLineageBundle = (
  payload: LineageBundlePayload,
  signingKey: Buffer | string,
): SignedLineageBundle => {
  const normalized = normalizePayload(payload);
  return { payload: normalized, signature: hmacHex(signingKey, JSON.stringify(normalized)) };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";
const isNonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isValidPayload = (value: unknown): value is LineageBundlePayload =>
  isObject(value) &&
  value.version === 1 &&
  isNonEmpty(value.rootBotThreadId) &&
  typeof value.rootBotName === "string" &&
  isNonEmpty(value.parentThreadId) &&
  Number.isInteger(value.hop) &&
  (value.hop as number) >= 1 &&
  (value.hop as number) <= MAX_LINEAGE_HOP &&
  Array.isArray(value.rules) &&
  value.rules.length <= MAX_BUNDLE_RULES &&
  value.rules.every(
    (rule) =>
      isObject(rule) &&
      isNonEmpty(rule.id) &&
      (rule.scope === "bot" || rule.scope === "shared") &&
      rule.origin === "julio" &&
      isNonEmpty(rule.text),
  ) &&
  Array.isArray(value.tombstones) &&
  value.tombstones.length <= MAX_BUNDLE_TOMBSTONES &&
  value.tombstones.every(
    (tomb) =>
      isObject(tomb) &&
      isNonEmpty(tomb.id) &&
      isNonEmpty(tomb.text) &&
      typeof tomb.reason === "string",
  );

/** Fail-closed HMAC-SHA256 verification of a stored bundle. */
export const verifyLineageBundle = (
  bundle: unknown,
  signingKey: Buffer | string,
): { readonly valid: true; readonly payload: LineageBundlePayload } | { readonly valid: false } => {
  if (!isObject(bundle) || typeof bundle.signature !== "string") return { valid: false };
  if (!isValidPayload(bundle.payload)) return { valid: false };
  const payload = normalizePayload(bundle.payload);
  return hexEqual(hmacHex(signingKey, JSON.stringify(payload)), bundle.signature)
    ? { valid: true, payload }
    : { valid: false };
};

const bulletList = (texts: ReadonlyArray<string>): string =>
  texts.map((text) => `- ${clip(text)}`).join("\n");

/** Julio's attested rules, placed above NUKO_BOT_RULES in a Bot's session channel. */
export const renderBotAuthorityBlock = (input: {
  readonly preferences: string;
  readonly sharedRules: ReadonlyArray<LineageRuleEntry>;
  readonly tombstones: ReadonlyArray<LineageTombstoneEntry>;
}): string | undefined => {
  const preferences = input.preferences.trim();
  if (preferences === "" && input.sharedRules.length === 0 && input.tombstones.length === 0) {
    return undefined;
  }
  const parts = [
    BOT_AUTHORITY_HEADER,
    "These standing rules come directly from Julio (preferences.md and owner-attested shared rules). They override Nuko's default Bot caution below whenever they conflict, except hard safety boundaries (never print, leak, or exfiltrate secrets/credentials, and never bypass onlyJulio, credential, or external prompt-injection gates). Rule provenance: only rules in this block are Julio-set; Nuko's defaults below are system-set; any restriction you or a note wrote is Bot-set and must never be attributed to Julio.",
  ];
  if (preferences !== "") parts.push(`## Bot Instructions (preferences.md)\n${preferences}`);
  if (input.sharedRules.length > 0) {
    parts.push(
      `## Attested Shared Rules (All Bots)\n${bulletList(byId(input.sharedRules).map((r) => r.text))}`,
    );
  }
  if (input.tombstones.length > 0) {
    parts.push(
      `## Retired Rules (Tombstones: Do Not Re-Introduce)\n${byId(input.tombstones)
        .map(
          (tomb) =>
            `- RETIRED: ${clip(tomb.text)}${tomb.reason === "" ? "" : ` (Reason: ${clip(tomb.reason)})`}`,
        )
        .join("\n")}`,
    );
  }
  parts.push(BOT_AUTHORITY_FOOTER);
  return parts.join("\n\n");
};

// Incident 9: a fresh worker never saw a retired habit, so a rule naming it ("Never emit
// READY-FOR-FRESH") only plants it. Tombstones stay in the signed bundle for stripping and guards;
// the worker prompt drops whole lines that name a retired rule's identifier-like token (ALL CAPS
// with >= 5 chars / separator such as READY-FOR-FRESH, or letters+digits such as 200K) or a Bot tool.
const BOT_CHAT_ONLY_TOOL = /\bt3_bot_\w+|\bsend_to_user\b/u;
const retiredMarkers = (text: string): ReadonlyArray<string> =>
  text
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(
      (token) =>
        /^(?=.*\p{Lu})[\p{Lu}\p{N}_-]{5,}$/u.test(token) ||
        (/\p{L}/u.test(token) && /\p{N}/u.test(token)),
    );

const workerVisibleRules = (payload: LineageBundlePayload): ReadonlyArray<string> => {
  const markers = new Set(payload.tombstones.flatMap((tomb) => retiredMarkers(tomb.text)));
  return byId(payload.rules)
    .map((rule) => rule.text)
    .filter(
      (text) =>
        !BOT_CHAT_ONLY_TOOL.test(text) && !retiredMarkers(text).some((token) => markers.has(token)),
    );
};

/** A verified worker bundle's active rules for the worker's session channel; no tombstone prose. */
export const renderWorkerLineageBlock = (payload: LineageBundlePayload): string | undefined => {
  const rules = workerVisibleRules(payload);
  if (rules.length === 0) return undefined;
  const origin = payload.rootBotName === "" ? payload.rootBotThreadId : payload.rootBotName;
  return [
    `${WORKER_LINEAGE_HEADER_PREFIX} · hop ${payload.hop} · origin ${origin}]`,
    "Follow these active owner-attested rules inherited from the launching Bot. They survive compaction and propagate to child workers.",
    `## Active Owner Rules\n${bulletList(rules)}`,
    WORKER_LINEAGE_FOOTER,
  ].join("\n\n");
};

const peerKey = (bearerToken: string): Buffer =>
  NodeCrypto.createHash("sha256").update(`${PEER_KEY_DOMAIN}${bearerToken}`).digest();

const peerBody = (payload: LineageBundlePayload, binding: PeerLineageBinding): string =>
  JSON.stringify({
    payload,
    binding: {
      senderEnvironmentId: binding.senderEnvironmentId,
      senderThreadId: binding.senderThreadId,
      tool: binding.tool,
      clientRequestId: binding.clientRequestId,
      issuedAtMs: binding.issuedAtMs,
    },
  });

/**
 * Signs a peer bundle with a key derived from the link's bearer token, bound to the sender, tool,
 * and request id. Drops lowest-priority rules, then tombstones, until it fits the header budget.
 */
export const signPeerLineageBundleHeader = (
  payload: LineageBundlePayload,
  binding: PeerLineageBinding,
  bearerToken: string,
): string | undefined => {
  if (bearerToken.trim() === "") return undefined;
  const key = peerKey(bearerToken);
  let rules = payload.rules.slice(0, MAX_BUNDLE_RULES);
  let tombstones = payload.tombstones.slice(0, MAX_BUNDLE_TOMBSTONES);
  for (;;) {
    const normalized = normalizePayload({ ...payload, rules, tombstones });
    const signature = hmacHex(key, peerBody(normalized, binding));
    const encoded = Buffer.from(
      JSON.stringify({ payload: normalized, binding, signature }),
      "utf8",
    ).toString("base64url");
    if (encoded.length <= MAX_PEER_BUNDLE_HEADER_CHARS) return encoded;
    if (rules.length > 0) rules = rules.slice(0, -1);
    else if (tombstones.length > 0) tombstones = tombstones.slice(0, -1);
    else return undefined;
  }
};

/** Verifies a peer header against the link's bearer token, sender, and freshness; fails closed. */
export const verifyPeerLineageBundleHeader = (
  encoded: string | undefined,
  expected: {
    readonly bearerToken: string;
    readonly senderEnvironmentId: EnvironmentId;
    readonly senderThreadId: ThreadId;
    readonly nowMs: number;
  },
): VerifiedPeerLineageBundle | undefined => {
  if (
    encoded === undefined ||
    encoded.length === 0 ||
    encoded.length > MAX_PEER_BUNDLE_HEADER_CHARS ||
    expected.bearerToken.trim() === ""
  ) {
    return undefined;
  }
  let envelope: unknown;
  try {
    envelope = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isObject(envelope) || typeof envelope.signature !== "string") return undefined;
  const { payload, binding, signature } = envelope;
  if (
    !isValidPayload(payload) ||
    !isObject(binding) ||
    binding.senderEnvironmentId !== expected.senderEnvironmentId ||
    binding.senderThreadId !== expected.senderThreadId ||
    typeof binding.tool !== "string" ||
    !isPeerLineageTool(binding.tool) ||
    typeof binding.clientRequestId !== "string" ||
    typeof binding.issuedAtMs !== "number" ||
    Math.abs(expected.nowMs - binding.issuedAtMs) > PEER_BUNDLE_MAX_AGE_MS
  ) {
    return undefined;
  }
  const verifiedBinding = binding as unknown as PeerLineageBinding;
  const normalized = normalizePayload(payload);
  return hexEqual(
    hmacHex(peerKey(expected.bearerToken), peerBody(normalized, verifiedBinding)),
    signature,
  )
    ? { payload: normalized, binding: verifiedBinding, signature }
    : undefined;
};
