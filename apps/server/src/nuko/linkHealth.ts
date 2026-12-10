import { nukoBotRoster } from "./botRoster.ts";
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
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { isManagedBox } from "./boxes/registry.ts";
import { OPEN_WORK_THRESHOLDS } from "./openWork/thresholds.ts";
import { ownerWords } from "./owner.ts";

/**
 * A link's session ends 30 days after an authenticated call renews it (at most once a day, on the
 * receiving server, which reports the new end in a header this server records). The address probe
 * used here is unauthenticated and never renews a link; `renewIdleLinks` makes that call instead.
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

const DAY_MS = 86_400_000;
// The receiving server's peer link lifetime and renewal step (EnvironmentAuth): a call moves the
// end back out to 30 days only once it is a day short, so calling sooner renews nothing.
const LINK_LIFETIME_MS = 30 * DAY_MS;
const LINK_RENEWAL_STEP_MS = DAY_MS;
const RENEWAL_CALL_TIMEOUT = "30 seconds";

/** Whether one authenticated call now would move a link's end back out. */
export const linkNeedsRenewal = (expiresAt: DateTime.DateTime, now: number): boolean => {
  const left = expiresAt.epochMilliseconds - now;
  return left > 0 && left <= LINK_LIFETIME_MS - LINK_RENEWAL_STEP_MS;
};

/**
 * Makes one read on each linked machine whose link that read would renew, about once a day per
 * link. A link otherwise renews only when a Bot or agent uses it, so a direction nobody used for
 * 30 days would expire. The peer's reply carries the link's new end, which the call stores here.
 */
export const renewIdleLinks = Effect.fn("Nuko.renewIdleLinks")(function* (
  links: Pick<PeerLinks.PeerLinks["Service"], "enabled" | "names" | "get">,
  peers: Pick<PeerMcpClient.PeerMcpClient["Service"], "call">,
) {
  const now = yield* Clock.currentTimeMillis;
  const stored = yield* Effect.forEach(yield* links.names, (name) => links.get(name.environmentId));
  // A box lives a week at most, well inside a link's 30 days, and a call would wake it.
  const due = stored.flatMap((link) =>
    Option.isSome(link) &&
    !isManagedBox(link.value.environmentId) &&
    linkNeedsRenewal(link.value.expiresAt, now)
      ? [link.value]
      : [],
  );
  yield* Effect.forEach(
    due,
    (link) =>
      // A saved link's token outlives the setting, so each queued call checks it first.
      links.enabled.pipe(
        Effect.flatMap((enabled) =>
          enabled
            ? peers.call({
                environmentId: link.environmentId,
                tool: "t3_environment_read",
                arguments: {},
                limits: { runtimeMode: "approval-required", interactionMode: "default" },
                success: Schema.Unknown,
              })
            : Effect.void,
        ),
        // A peer that answers its probe and then stalls must not hold up the chief's warnings.
        Effect.timeout(RENEWAL_CALL_TIMEOUT),
        // An unreachable or refused link is already on its listing and the chief's warnings.
        Effect.catchCause((cause) =>
          Effect.logDebug("Could not renew an idle link.", {
            environmentId: link.environmentId,
            cause,
          }),
        ),
      ),
    { concurrency: 4, discard: true },
  );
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
      text: `The link to ${link.name} (environmentId ${link.environmentId}) ${when}. Bots cannot reach that machine once it ends. Tell ${ownerWords().name}, so ${ownerWords().they} can link it again from Settings.`,
    };
  }
  if (
    link.unreachableSince !== undefined &&
    now - Date.parse(link.unreachableSince) >= OPEN_WORK_THRESHOLDS.linkUnreachableMs
  ) {
    return {
      key: `nuko-link-down:${link.environmentId}:${link.unreachableSince}`,
      text: `${link.name} (environmentId ${link.environmentId}) has been unreachable since ${link.unreachableSince}. Work on it cannot be followed. Tell ${ownerWords().name}.`,
    };
  }
  return null;
};

/**
 * Renews idle links on every server, then wakes the chief once for each link that ends soon or has
 * been down a day.
 */
export const checkLinkHealth = Effect.fn("Nuko.checkLinkHealth")(function* () {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peers = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  if (Option.isSome(links) && Option.isSome(peers)) {
    yield* renewIdleLinks(links.value, peers.value).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Could not renew idle links.", { cause })),
    );
  }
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
  const roster = yield* nukoBotRoster(projections.value);
  const chief = nukoChief(roster);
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
