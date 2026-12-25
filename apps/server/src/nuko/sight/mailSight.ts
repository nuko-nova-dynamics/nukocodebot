import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { catchUpRoutinePrompt } from "../catchUpRoutinePrompt.ts";
import { formatOwnerTime } from "../dayReview/time.ts";
import type { BehestMailbox } from "../promises/sentMail.ts";

const BLIND_AFTER_MS = 60 * 60_000;
const LONGEST_SYNC_PAUSE_MS = 30 * 60_000;

const SERVICE = "behest";

export interface SightRow {
  readonly source: string;
  readonly address: string;
  readonly read_ms: number;
  readonly good_ms: number | null;
  readonly blind_ms: number | null;
  readonly why: string | null;
  readonly notice: "none" | "told" | "quiet";
}

export type SightReading =
  | { readonly mailboxes: ReadonlyArray<BehestMailbox> }
  | { readonly failed: string };

export interface SightChange {
  readonly rows: ReadonlyArray<SightRow>;
  readonly wentBlind: ReadonlyArray<SightRow>;
  readonly cameBack: ReadonlyArray<SightRow>;
}

const serviceIsOut = (row: SightRow | undefined) =>
  row !== undefined && row.blind_ms !== null && row.notice !== "none";

const stillInBehest = (rows: ReadonlyArray<SightRow>) => {
  const mailboxes = rows.filter((row) => row.source !== SERVICE);
  const lastListed = Math.max(...mailboxes.map((row) => row.read_ms));
  return mailboxes.filter((row) => row.read_ms === lastListed);
};

export const judgeMailSight = (
  before: ReadonlyArray<SightRow>,
  reading: SightReading,
  now: number,
): SightChange => {
  const known = new Map(
    [...before.filter((row) => row.source === SERVICE), ...stillInBehest(before)].map((row) => [
      row.source,
      row,
    ]),
  );
  const rows: SightRow[] = [];
  const wentBlind: SightRow[] = [];
  const cameBack: SightRow[] = [];
  const record = (row: SightRow, tellIfUntold: boolean) => {
    const old = known.get(row.source);
    if (row.blind_ms === null) {
      if (old?.notice === "told") cameBack.push(old);
      rows.push({ ...row, notice: "none" });
      return;
    }
    const since = old?.blind_ms ?? row.blind_ms;
    if (tellIfUntold && row.notice === "none") {
      const told = { ...row, blind_ms: since, notice: "told" as const };
      wentBlind.push(told);
      rows.push(told);
    } else rows.push({ ...row, blind_ms: since });
  };

  const service = known.get(SERVICE);
  const serviceRow = {
    source: SERVICE,
    address: "",
    read_ms: now,
    good_ms: service?.good_ms ?? null,
    notice: service?.notice ?? "none",
  };
  if ("failed" in reading) {
    const since = service?.blind_ms ?? now;
    record({ ...serviceRow, blind_ms: since, why: reading.failed }, now - since >= BLIND_AFTER_MS);
    return { rows, wentBlind, cameBack };
  }

  const goodOf = (mailbox: BehestMailbox) => mailbox.lastSyncAt ?? mailbox.connectedAt;
  const working = reading.mailboxes.filter(
    (mailbox) => mailbox.status === "connected" && goodOf(mailbox) !== null,
  );
  const newest = Math.max(...working.map((mailbox) => goodOf(mailbox) ?? 0));
  const fewestThatShowAnOutage = serviceIsOut(service) ? 1 : 2;
  const stalled = working.length >= fewestThatShowAnOutage && now - newest > BLIND_AFTER_MS;
  if (stalled) {
    const seenBefore = before.some((row) => row.source !== SERVICE);
    record(
      {
        ...serviceRow,
        blind_ms: newest,
        why: "Behest has not synced any mailbox since then.",
        notice: seenBefore ? serviceRow.notice : "quiet",
      },
      true,
    );
  } else if (service !== undefined) {
    record(
      {
        ...serviceRow,
        good_ms: serviceIsOut(service) ? now : service.good_ms,
        blind_ms: null,
        why: null,
      },
      false,
    );
  }
  const outageEndedMs = serviceIsOut(service) ? now : (service?.good_ms ?? 0);
  const hadTimeToCatchUp = now - outageEndedMs > BLIND_AFTER_MS;
  const syncsOthers = working.length <= 1 || now - newest <= LONGEST_SYNC_PAUSE_MS;
  const lateIsNews = hadTimeToCatchUp && syncsOthers;
  for (const mailbox of reading.mailboxes) {
    const old = known.get(mailbox.id);
    const wasBlind = old !== undefined && old.blind_ms !== null;
    const good = goodOf(mailbox);
    const connected = mailbox.status === "connected";
    const late = good !== null && now - good > BLIND_AFTER_MS;
    const why = !connected
      ? mailbox.signInRefused
        ? "The mail provider refused the sign-in. Reconnect the mailbox in Behest."
        : "Behest reports a problem with its connection. Check the mailbox in Behest."
      : late
        ? "Behest has not synced it since then."
        : null;
    record(
      {
        source: mailbox.id,
        address: mailbox.address,
        read_ms: now,
        good_ms: good,
        blind_ms: why === null ? null : (good ?? now),
        why,
        notice: old === undefined ? "quiet" : old.notice,
      },
      wasBlind && (!connected || lateIsNews),
    );
  }
  return { rows, wentBlind, cameBack };
};

const at = (ms: number) => formatOwnerTime(DateTime.formatIso(DateTime.makeUnsafe(ms)));

export const wentBlindMessage = (row: SightRow) =>
  [
    row.source === SERVICE
      ? `I can't check any mailbox since ${at(row.blind_ms!)}. ${row.why}`
      : `I can't see new mail in ${row.address} since ${at(row.blind_ms!)}. ${row.why}`,
    `Until it is back, a quiet check of it says "Couldn't see", not "Nothing new".`,
  ].join("\n");

export const cameBackMessage = (row: SightRow) =>
  row.source === SERVICE
    ? `I can check the mailboxes again. I couldn't since ${at(row.blind_ms!)}.`
    : `I can see new mail in ${row.address} again. I couldn't since ${at(row.blind_ms!)}.`;

export const ensureMailSightTable = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_mail_sight (
      source TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      read_ms INTEGER NOT NULL,
      good_ms INTEGER,
      blind_ms INTEGER,
      why TEXT,
      notice TEXT NOT NULL
    )
  `.pipe(Effect.asVoid);

export const readMailSight = (sql: SqlClient.SqlClient) =>
  sql<SightRow>`SELECT * FROM nuko_mail_sight`;

export const saveMailSight = (sql: SqlClient.SqlClient, rows: ReadonlyArray<SightRow>) =>
  sql.withTransaction(
    Effect.forEach(
      rows,
      (row) => sql`
        INSERT OR REPLACE INTO nuko_mail_sight
          (source, address, read_ms, good_ms, blind_ms, why, notice)
        VALUES (${row.source}, ${row.address}, ${row.read_ms}, ${row.good_ms}, ${row.blind_ms},
          ${row.why}, ${row.notice})
      `,
      { discard: true },
    ),
  );

export const forgetMailSight = (sql: SqlClient.SqlClient) =>
  sql`DELETE FROM nuko_mail_sight`.pipe(Effect.asVoid);

const names = (text: string, name: string) =>
  name !== "" &&
  new RegExp(
    `(?<![\\w.%+-])${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w-]|\\.\\w)`,
    "iu",
  ).test(text);

export type CheckSight =
  | { readonly kind: "sees" | "unproven" | "removed"; readonly mailboxes: ReadonlyArray<SightRow> }
  | {
      readonly kind: "blind";
      readonly mailboxes: ReadonlyArray<SightRow>;
      readonly blind: string;
    };

export const checkSight = (
  rows: ReadonlyArray<SightRow>,
  text: string,
  now: number,
): CheckSight => {
  const isNamed = (row: SightRow) =>
    row.source !== SERVICE && (names(text, row.source) || names(text, row.address));
  const mailboxes = stillInBehest(rows).filter(isNamed);
  if (mailboxes.length === 0)
    return { kind: rows.some(isNamed) ? "removed" : "unproven", mailboxes };
  const service = rows.find((row) => row.source === SERVICE);
  if (service !== undefined && serviceIsOut(service) && now - service.read_ms <= BLIND_AFTER_MS)
    return { kind: "blind", mailboxes, blind: `any mailbox since ${at(service.blind_ms!)}` };
  const fresh = mailboxes.filter((row) => now - row.read_ms <= BLIND_AFTER_MS);
  const blind = fresh.filter((row) => row.blind_ms !== null);
  if (blind.length > 0)
    return {
      kind: "blind",
      mailboxes,
      blind: blind.map((row) => `${row.address} since ${at(row.blind_ms!)}`).join(", "),
    };
  return {
    kind:
      fresh.length === mailboxes.length && fresh.every((row) => row.good_ms !== null)
        ? "sees"
        : "unproven",
    mailboxes,
  };
};

export const mailSeenJson = ({ mailboxes }: CheckSight, prompt: string): string | null =>
  mailboxes.length === 0
    ? null
    : JSON.stringify({
        prompt,
        mailboxes: mailboxes.map((row) => ({
          mailbox: row.source,
          lastSyncAt:
            row.good_ms === null ? null : DateTime.formatIso(DateTime.makeUnsafe(row.good_ms)),
        })),
      });

export const CHECKS_PREFIX = "Checks: ";

const NAMES_MAX = 6;
const LINE_MAX_CHARS = 1_200;
const listed = (all: ReadonlyArray<string>) =>
  all.length <= NAMES_MAX
    ? all.join("; ")
    : `${all.slice(0, NAMES_MAX).join("; ")} and ${all.length - NAMES_MAX} more`;

export const readChecksLine = Effect.fn("NukoMailSight.checksLine")(function* (
  sql: SqlClient.SqlClient,
  now: number,
) {
  const rows = yield* readMailSight(sql);
  if (rows.length === 0) return null;
  const checks = yield* sql<{ title: string; prompt: string; mail_seen: string | null }>`
    SELECT t.title, t.prompt, (
      SELECT json_extract(runs.mail_seen, '$.mailboxes') FROM nuko_routine_runs AS runs
      WHERE runs.task_id = t.task_id
        AND json_extract(runs.mail_seen, '$.prompt') = rtrim(t.prompt, char(32, 9, 10, 13))
      ORDER BY runs.started_at DESC LIMIT 1
    ) AS mail_seen
    FROM nuko_routines AS r JOIN scheduled_tasks AS t ON t.task_id = r.task_id
    WHERE t.enabled = 1 AND r.kind IS NULL AND r.disabled_reason IS NULL
      AND json_extract(t.schedule_json, '$.type') NOT IN ('webhook', 'once')
      AND t.prompt <> ${catchUpRoutinePrompt}
      AND t.task_id NOT IN (SELECT task_id FROM nuko_morning_brief)
      AND t.task_id NOT IN (SELECT task_id FROM nuko_voice_check)
    ORDER BY t.title
  `;
  if (checks.length === 0) return null;
  let sees = 0;
  const blind: string[] = [];
  const unproven: string[] = [];
  for (const check of checks) {
    const sight = checkSight(rows, `${check.prompt}\n${check.mail_seen ?? ""}`, now);
    if (sight.kind === "removed") continue;
    const title = check.title.replace(/\s+/gu, " ").trim().slice(0, 60);
    if (sight.kind === "sees") sees++;
    else if (sight.kind === "blind") blind.push(`${title}: ${sight.blind}`);
    else unproven.push(title);
  }
  if (sees + blind.length + unproven.length === 0) return null;
  const parts = [
    `${sees} can see`,
    ...(blind.length === 0
      ? []
      : [`${blind.length} ${blind.length === 1 ? "is" : "are"} blind (${listed(blind)})`]),
    ...(unproven.length === 0 ? [] : [`${unproven.length} can't be proven (${listed(unproven)})`]),
  ];
  const line = `${CHECKS_PREFIX}${parts.join(", ")}.`;
  return line.length <= LINE_MAX_CHARS ? line : `${line.slice(0, LINE_MAX_CHARS - 1)}…`;
});
