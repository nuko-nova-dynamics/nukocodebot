import { nukoChief } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotService from "../bots/BotService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";

/**
 * A link's session ends 30 days after an authenticated call renews it (at most once a day, on the
 * receiving server, which reports the new end in a header this server records). The address probe
 * used here is unauthenticated and never renews a link.
 */
export const NukoLinkHealth = Schema.Struct({
  environmentId: Schema.String,
  name: Schema.String,
  reachable: Schema.Boolean,
  expiresAt: Schema.String,
  /** When this server first found it unreachable, while it still is. */
  unreachableSince: Schema.optional(Schema.String),
});
export type NukoLinkHealth = typeof NukoLinkHealth.Type;

interface HealthRow {
  readonly environment_id: string;
  readonly unreachable_since: string | null;
}

// Nuko's own table, created here like `nuko_routines`, so upstream migration numbers never collide.
const ensureTable = (sql: SqlClient.SqlClient) =>
  sql`
    CREATE TABLE IF NOT EXISTS nuko_link_health (
      environment_id TEXT PRIMARY KEY,
      unreachable_since TEXT
    )
  `;

/** Probes every link and records since when each unreachable one has been down. */
const readLinkHealth = Effect.fn("Nuko.readLinkHealth")(function* (
  links: Pick<PeerLinks.PeerLinks["Service"], "list">,
  sql: SqlClient.SqlClient,
) {
  yield* ensureTable(sql);
  const listed = yield* links.list;
  const rows = yield* sql<HealthRow>`SELECT * FROM nuko_link_health`;
  const since = new Map(rows.map((row) => [row.environment_id, row.unreachable_since]));
  const now = DateTime.formatIso(yield* DateTime.now);
  const health: Array<NukoLinkHealth> = [];
  for (const link of listed) {
    const reachable = link.status === "reachable";
    const down = reachable ? null : (since.get(link.environmentId) ?? now);
    if (down !== (since.get(link.environmentId) ?? null)) {
      yield* sql`
        INSERT INTO nuko_link_health (environment_id, unreachable_since)
        VALUES (${link.environmentId}, ${down})
        ON CONFLICT (environment_id) DO UPDATE SET unreachable_since = excluded.unreachable_since
      `;
    }
    health.push({
      environmentId: link.environmentId,
      name: link.label,
      reachable,
      expiresAt: DateTime.formatIso(link.expiresAt),
      ...(down === null ? {} : { unreachableSince: down }),
    });
  }
  const linked = new Set<string>(listed.map((link) => link.environmentId));
  for (const row of rows) {
    if (!linked.has(row.environment_id))
      yield* sql`DELETE FROM nuko_link_health WHERE environment_id = ${row.environment_id}`;
  }
  return health;
});

/** What wakes the chief about one link, once per expiry or outage. Null when nothing does. */
export const linkWarning = (
  link: NukoLinkHealth,
  now: number,
): { readonly key: string; readonly text: string } | null => {
  const expiresAt = Date.parse(link.expiresAt);
  if (expiresAt - now <= OPEN_WORK_THRESHOLDS.linkExpiresSoonMs) {
    const when = expiresAt <= now ? "has expired" : `expires ${link.expiresAt}`;
    return {
      key: `nuko-link-expiry:${link.environmentId}:${link.expiresAt}`,
      text: `The link to ${link.name} (environmentId ${link.environmentId}) ${when}. Bots cannot reach that machine once it ends. Tell Julio, so he can link it again from Settings.`,
    };
  }
  if (
    link.unreachableSince !== undefined &&
    now - Date.parse(link.unreachableSince) >= OPEN_WORK_THRESHOLDS.linkUnreachableMs
  ) {
    return {
      key: `nuko-link-down:${link.environmentId}:${link.unreachableSince}`,
      text: `${link.name} (environmentId ${link.environmentId}) has been unreachable since ${link.unreachableSince}. Work on it cannot be followed. Tell Julio.`,
    };
  }
  return null;
};

/** Wakes the chief once for each link that ends soon or has been down a day. */
export const checkLinkHealth = Effect.fn("Nuko.checkLinkHealth")(function* () {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const bots = yield* Effect.serviceOption(BotService.BotService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  if (
    Option.isNone(links) ||
    Option.isNone(sql) ||
    Option.isNone(bots) ||
    Option.isNone(projections)
  )
    return;
  const roster = yield* Effect.forEach(
    yield* projections.value.listBots(),
    ({ threadId }) => projections.value.findThread(threadId),
    { concurrency: 8 },
  );
  const chief = nukoChief(roster.filter((thread) => thread != null));
  if (chief === undefined) return;
  const health = yield* readLinkHealth(links.value, sql.value);
  const now = yield* Clock.currentTimeMillis;
  for (const link of health) {
    const warning = linkWarning(link, now);
    if (warning === null) continue;
    const text = `Link update.\n${warning.text}`;
    yield* bots.value.wakeLinkedLaunch({
      botThreadId: chief.id,
      key: warning.key,
      text,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: `Link to ${link.name} needs attention`,
        detail: text,
      },
      ends: [],
    });
  }
});

/** The links for the chief's status read; null when this server has none to show. */
export const chiefLinkHealth = Effect.gen(function* () {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(links) || Option.isNone(sql)) return null;
  return yield* readLinkHealth(links.value, sql.value).pipe(Effect.orElseSucceed(() => null));
});
