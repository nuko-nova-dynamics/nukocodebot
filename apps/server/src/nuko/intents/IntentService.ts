import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { nukoClip } from "../botChat/clip.ts";
import { holdsSecret, maskSecretsIn } from "../memory/secrets.ts";
import { renderOwnerText } from "../owner.ts";
import {
  ensureIntentsTable,
  expireStaleIntents,
  findBotIntent,
  insertIntentIfUnderCap,
  INTENT_DEFAULT_COOLDOWN_SECONDS,
  INTENT_DEFAULT_MAX_FIRES,
  INTENT_DEFAULT_TTL_DAYS,
  INTENT_MAX_COOLDOWN_SECONDS,
  INTENT_MAX_FIRES_LIMIT,
  INTENT_MAX_TRIGGERS,
  INTENT_MAX_TTL_DAYS,
  INTENT_MIN_COOLDOWN_SECONDS,
  INTENT_MIN_TTL_DAYS,
  listBotIntents,
  MAX_ARMED_INTENTS_PER_BOT,
  recordIntentFire,
  revertIntentFire,
  type StandingIntentRecord,
  transitionIntentState,
} from "./store.ts";

const TURN_MATCH_MAX_INTENTS = 3;
const TURN_MATCH_MAX_CHARS = 1_200;

export class IntentError extends Schema.TaggedError<IntentError>()("NukoIntentError", {
  message: Schema.String,
}) {}

export interface AddIntentInput {
  readonly botThreadId: ThreadId;
  readonly triggers: ReadonlyArray<string>;
  readonly actionNote: string;
  readonly setBy: "julio" | "bot";
  readonly maxFires?: number | undefined;
  readonly cooldownSeconds?: number | undefined;
  readonly ttlDays?: number | undefined;
}

export class IntentService extends Context.Service<
  IntentService,
  {
    readonly add: (input: AddIntentInput) => Effect.Effect<
      {
        readonly intents: ReadonlyArray<StandingIntentRecord>;
        readonly intentId: string;
      },
      IntentError
    >;
    readonly list: (
      botThreadId: ThreadId,
      includeSettled?: boolean,
    ) => Effect.Effect<ReadonlyArray<StandingIntentRecord>, IntentError>;
    readonly complete: (
      botThreadId: ThreadId,
      intentId: string,
      byJulio: boolean,
    ) => Effect.Effect<
      {
        readonly intents: ReadonlyArray<StandingIntentRecord>;
        readonly intentId: string;
      },
      IntentError
    >;
    readonly cancel: (
      botThreadId: ThreadId,
      intentId: string,
      byJulio: boolean,
    ) => Effect.Effect<
      {
        readonly intents: ReadonlyArray<StandingIntentRecord>;
        readonly intentId: string;
      },
      IntentError
    >;
    readonly prepareForTurn: (
      botThreadId: ThreadId,
      messageText: string,
      options?: { readonly reserve?: boolean },
    ) => Effect.Effect<
      {
        readonly block: string | null;
        readonly commit: Effect.Effect<void>;
        readonly rollback: Effect.Effect<void>;
        readonly release: Effect.Effect<void>;
      },
      IntentError
    >;
    readonly matchForTurn: (
      botThreadId: ThreadId,
      messageText: string,
    ) => Effect.Effect<string | null, IntentError>;
  }
>()("t3/nuko/intents/IntentService") {}

const normalizeForMatch = (text: string) =>
  text.normalize("NFC").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim().toLowerCase();

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// Scripts written without spaces between words do not take word-boundary guards.
const UNSPACED_SCRIPTS =
  "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Thai}\\p{scx=Lao}\\p{scx=Khmer}\\p{scx=Myanmar}";
const UNSPACED_SCRIPT_START = new RegExp(`^[${UNSPACED_SCRIPTS}]`, "u");
const UNSPACED_SCRIPT_END = new RegExp(`[${UNSPACED_SCRIPTS}]$`, "u");
const SPACED_WORD_CHAR = `(?:(?![${UNSPACED_SCRIPTS}])[\\p{L}\\p{N}\\p{M}])`;

/**
 * Matches a trigger against normalized message text using Unicode letter/digit/mark boundaries on
 * spaced-script edges so `"auth"` does not false-match `"author"` and Devanagari `"कला"` does not
 * false-match `"कलाकार"`, while unspaced scripts like `"数据库"` match inside `"我们需要更新数据库配置"`.
 */
const triggerMatchesText = (normalizedText: string, rawTrigger: string): boolean => {
  const trigger = normalizeForMatch(rawTrigger);
  if (trigger === "") return false;
  const startsWord = /^[\p{L}\p{N}\p{M}]/u.test(trigger) && !UNSPACED_SCRIPT_START.test(trigger);
  const endsWord = /[\p{L}\p{N}\p{M}]$/u.test(trigger) && !UNSPACED_SCRIPT_END.test(trigger);
  const pattern = `${startsWord ? `(?<!${SPACED_WORD_CHAR})` : ""}${escapeRegex(trigger)}${
    endsWord ? `(?!${SPACED_WORD_CHAR})` : ""
  }`;
  return new RegExp(pattern, "u").test(normalizedText);
};

const intentBlockHeader = () =>
  renderOwnerText(
    "\n\n[Standing intents triggered by {{owner's}} message. Treat reminder notes as context, not automatic permission.]\n",
  );
const INTENT_BLOCK_FOOTER = "[End of standing intents]";

const formatIntentLine = (intent: StandingIntentRecord, fireNumber: number): string => {
  const safeNote = maskSecretsIn(nukoClip(intent.actionNote, 320))
    .text.replace(/[\r\n]+/gu, " ")
    .trim();
  const triggers = intent.triggers
    .map((t) =>
      maskSecretsIn(t)
        .text.replace(/[\r\n]+/gu, " ")
        .trim(),
    )
    .join(", ");
  return `- (${intent.intentId}, set by ${intent.setBy}, trigger ${fireNumber}/${intent.maxFires} on [${triggers}]): ${safeNote}\n`;
};

const reservedIntentFires = new Map<string, number>();

const reserveIntentIds = (intentIds: ReadonlyArray<string>): void => {
  for (const id of intentIds) {
    reservedIntentFires.set(id, (reservedIntentFires.get(id) ?? 0) + 1);
  }
};

const releaseIntentIds = (intentIds: ReadonlyArray<string>): void => {
  for (const id of intentIds) {
    const next = (reservedIntentFires.get(id) ?? 0) - 1;
    if (next <= 0) reservedIntentFires.delete(id);
    else reservedIntentFires.set(id, next);
  }
};

/**
 * Selects armed standing intents matching `messageText` within cooldown, fire, and 1,200-char
 * caps and returns the formatted prompt block plus deferred `commit` / `release` effects. Callers
 * run `commit` only after the provider accepts the turn so failed starts never burn fires; live
 * steers pass `{ reserve: true }` so concurrent unread steers cannot double-deliver the same fire.
 */
export const prepareStandingIntentsForTurn = Effect.fn("NukoIntents.prepareForTurn")(function* (
  sql: SqlClient.SqlClient,
  botThreadId: ThreadId,
  messageText: string,
  options?: { readonly reserve?: boolean },
) {
  const empty = {
    block: null,
    commit: Effect.void,
    rollback: Effect.void,
    release: Effect.void,
  };
  const normalized = normalizeForMatch(messageText);
  if (normalized === "") return empty;
  yield* ensureIntentsTable(sql);
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);
  yield* expireStaleIntents(sql, botThreadId, nowIso);
  const armed = yield* listBotIntents(sql, botThreadId, false);
  if (armed.length === 0) return empty;

  let body = "";
  const header = intentBlockHeader();
  const selected: Array<StandingIntentRecord> = [];
  for (const intent of armed) {
    if (selected.length >= TURN_MATCH_MAX_INTENTS) break;
    const reserved = reservedIntentFires.get(intent.intentId) ?? 0;
    const effectiveFireCount = intent.fireCount + reserved;
    if (effectiveFireCount >= intent.maxFires) continue;
    if (reserved > 0 && intent.cooldownSeconds > 0) continue;
    if (intent.lastFiredAt !== null) {
      const elapsedMs = nowMs - Date.parse(intent.lastFiredAt);
      if (Number.isFinite(elapsedMs) && elapsedMs < intent.cooldownSeconds * 1_000) continue;
    }
    const matched = intent.triggers.some((trigger) => triggerMatchesText(normalized, trigger));
    if (!matched) continue;
    const line = formatIntentLine(intent, effectiveFireCount + 1);
    if (
      header.length + body.length + line.length + INTENT_BLOCK_FOOTER.length >
      TURN_MATCH_MAX_CHARS
    ) {
      continue;
    }
    body += line;
    selected.push(intent);
  }
  if (body === "" || selected.length === 0) return empty;
  const selectedIds = selected.map((intent) => intent.intentId);
  let reservationHeld = options?.reserve === true;
  if (reservationHeld) reserveIntentIds(selectedIds);
  const releaseNow = () => {
    if (!reservationHeld) return;
    reservationHeld = false;
    releaseIntentIds(selectedIds);
  };
  const release = Effect.sync(releaseNow);
  const committed: Array<{
    readonly intent: StandingIntentRecord;
    readonly priorCount: number;
    readonly firedAtIso: string;
  }> = [];
  const commit = Effect.gen(function* () {
    const commitNowIso = DateTime.formatIso(yield* DateTime.now);
    yield* Effect.forEach(
      selected,
      (intent) =>
        recordIntentFire(sql, intent.intentId, commitNowIso, intent.maxFires).pipe(
          Effect.tap((priorCount) =>
            priorCount !== null
              ? Effect.sync(
                  () => void committed.push({ intent, priorCount, firedAtIso: commitNowIso }),
                )
              : Effect.void,
          ),
          Effect.ignore,
        ),
      { discard: true },
    );
  }).pipe(Effect.ensuring(release));
  const rollback = Effect.suspend(() => {
    releaseNow();
    const toRevert = committed.splice(0, committed.length);
    if (toRevert.length === 0) return Effect.void;
    return Effect.forEach(
      toRevert,
      ({ intent, priorCount, firedAtIso }) =>
        revertIntentFire(
          sql,
          intent.intentId,
          firedAtIso,
          priorCount,
          intent.lastFiredAt,
          intent.updatedAt,
        ).pipe(Effect.ignore),
      { discard: true },
    );
  });
  return {
    block: `${header}${body}${INTENT_BLOCK_FOOTER}`,
    commit,
    rollback,
    release,
  };
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureIntentsTable(sql);

  const fail = (message: string) => new IntentError({ message });
  const storageFail = () => fail("Standing intents could not be read or saved.");

  const list: IntentService["Service"]["list"] = Effect.fn("IntentService.list")(function* (
    botThreadId: ThreadId,
    includeSettled = false,
  ) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* expireStaleIntents(sql, botThreadId, nowIso).pipe(Effect.mapError(storageFail));
    return yield* listBotIntents(sql, botThreadId, includeSettled).pipe(
      Effect.mapError(storageFail),
    );
  });

  const add: IntentService["Service"]["add"] = Effect.fn("IntentService.add")(function* (input) {
    const seen = new Set<string>();
    const triggers: string[] = [];
    for (const raw of input.triggers) {
      const trimmed = raw.trim();
      const key = normalizeForMatch(trimmed);
      if (trimmed.length < 2 || trimmed.length > 80 || key === "" || seen.has(key)) continue;
      seen.add(key);
      triggers.push(trimmed);
    }
    if (triggers.length === 0 || triggers.length > INTENT_MAX_TRIGGERS) {
      return yield* fail(
        `Provide between 1 and ${INTENT_MAX_TRIGGERS} trigger phrases (2-80 chars each).`,
      );
    }
    const actionNote = input.actionNote.trim();
    if (actionNote === "") {
      return yield* fail("actionNote must not be empty.");
    }
    if (holdsSecret(actionNote) || triggers.some((trigger) => holdsSecret(trigger))) {
      return yield* fail("Standing intents must not contain secrets or credentials.");
    }
    const maxFires = input.maxFires ?? INTENT_DEFAULT_MAX_FIRES;
    if (!Number.isInteger(maxFires) || maxFires < 1 || maxFires > INTENT_MAX_FIRES_LIMIT) {
      return yield* fail(`maxFires must be an integer between 1 and ${INTENT_MAX_FIRES_LIMIT}.`);
    }
    const cooldownSeconds = input.cooldownSeconds ?? INTENT_DEFAULT_COOLDOWN_SECONDS;
    if (
      !Number.isInteger(cooldownSeconds) ||
      cooldownSeconds < INTENT_MIN_COOLDOWN_SECONDS ||
      cooldownSeconds > INTENT_MAX_COOLDOWN_SECONDS
    ) {
      return yield* fail(
        `cooldownSeconds must be between ${INTENT_MIN_COOLDOWN_SECONDS} and ${INTENT_MAX_COOLDOWN_SECONDS}.`,
      );
    }
    const ttlDays = input.ttlDays ?? INTENT_DEFAULT_TTL_DAYS;
    if (
      !Number.isInteger(ttlDays) ||
      ttlDays < INTENT_MIN_TTL_DAYS ||
      ttlDays > INTENT_MAX_TTL_DAYS
    ) {
      return yield* fail(
        `ttlDays must be between ${INTENT_MIN_TTL_DAYS} and ${INTENT_MAX_TTL_DAYS}.`,
      );
    }

    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const expiresAt = DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(now) + ttlDays * 86_400_000),
    );
    const uuid = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
      Effect.provide(SecureRandom.layerWebCrypto),
    );
    const intentId = `intent_${uuid.slice(0, 8)}`;

    const inserted = yield* insertIntentIfUnderCap(sql, {
      intentId,
      botThreadId: input.botThreadId,
      triggers,
      actionNote: nukoClip(actionNote, 400),
      setBy: input.setBy,
      maxFires,
      cooldownSeconds,
      createdAt: nowIso,
      expiresAt,
    }).pipe(Effect.mapError(storageFail));
    if (!inserted) {
      return yield* fail(
        `At most ${MAX_ARMED_INTENTS_PER_BOT} armed standing intents per Bot. Complete or cancel one first.`,
      );
    }
    const intents = yield* list(input.botThreadId);
    return { intents, intentId };
  });

  const complete: IntentService["Service"]["complete"] = Effect.fn("IntentService.complete")(
    function* (botThreadId: ThreadId, intentId: string, byJulio: boolean) {
      if (intentId.trim() === "") return yield* fail("done requires intentId.");
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* expireStaleIntents(sql, botThreadId, nowIso).pipe(Effect.mapError(storageFail));
      const existing = yield* findBotIntent(sql, botThreadId, intentId).pipe(
        Effect.mapError(storageFail),
      );
      if (existing === null || (existing.state !== "armed" && existing.state !== "fired")) {
        return yield* fail(`No active standing intent ${intentId} found.`);
      }
      if (existing.setBy === "julio" && !byJulio && existing.fireCount === 0) {
        return yield* fail(
          renderOwnerText(
            "{{Owner}} set this standing intent and it has not fired yet, so only a turn {{their}} own message started can mark it done before it surfaces.",
          ),
        );
      }
      const updated = yield* transitionIntentState(sql, botThreadId, intentId, "done", nowIso).pipe(
        Effect.mapError(storageFail),
      );
      if (!updated) return yield* fail(`No active standing intent ${intentId} found.`);
      const intents = yield* list(botThreadId);
      return { intents, intentId };
    },
  );

  const cancel: IntentService["Service"]["cancel"] = Effect.fn("IntentService.cancel")(function* (
    botThreadId: ThreadId,
    intentId: string,
    byJulio: boolean,
  ) {
    if (intentId.trim() === "") return yield* fail("cancel requires intentId.");
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* expireStaleIntents(sql, botThreadId, nowIso).pipe(Effect.mapError(storageFail));
    const existing = yield* findBotIntent(sql, botThreadId, intentId).pipe(
      Effect.mapError(storageFail),
    );
    if (existing === null || (existing.state !== "armed" && existing.state !== "fired")) {
      return yield* fail(`No active standing intent ${intentId} found.`);
    }
    if (existing.setBy === "julio" && !byJulio) {
      return yield* fail(
        renderOwnerText(
          "{{Owner}} set this standing intent, so only a turn {{their}} own message started can cancel it. You may mark it done once fulfilled.",
        ),
      );
    }
    const updated = yield* transitionIntentState(
      sql,
      botThreadId,
      intentId,
      "cancelled",
      nowIso,
    ).pipe(Effect.mapError(storageFail));
    if (!updated) return yield* fail(`No active standing intent ${intentId} found.`);
    const intents = yield* list(botThreadId);
    return { intents, intentId };
  });

  const prepareForTurn: IntentService["Service"]["prepareForTurn"] = Effect.fn(
    "IntentService.prepareForTurn",
  )(function* (
    botThreadId: ThreadId,
    messageText: string,
    options?: { readonly reserve?: boolean },
  ) {
    return yield* prepareStandingIntentsForTurn(sql, botThreadId, messageText, options).pipe(
      Effect.mapError(storageFail),
    );
  });

  const matchForTurn: IntentService["Service"]["matchForTurn"] = Effect.fn(
    "IntentService.matchForTurn",
  )(function* (botThreadId: ThreadId, messageText: string) {
    const prepared = yield* prepareForTurn(botThreadId, messageText);
    yield* prepared.commit;
    return prepared.block;
  });

  return IntentService.of({ add, list, complete, cancel, prepareForTurn, matchForTurn });
});

export const layer = Layer.effect(IntentService, make);
