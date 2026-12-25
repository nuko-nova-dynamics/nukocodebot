import { nukoChief } from "@t3tools/contracts/nuko";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makePostToOwner } from "../botChat/postToOwner.ts";
import { nukoBotRoster } from "../botRoster.ts";
import { readBehestMailboxes } from "../promises/sentMail.ts";
import { behestReader } from "../watchers/sources.ts";
import {
  cameBackMessage,
  ensureMailSightTable,
  forgetMailSight,
  judgeMailSight,
  readMailSight,
  saveMailSight,
  type SightRow,
  wentBlindMessage,
} from "./mailSight.ts";

export const makeMailSightLook = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettingsService;
  const postToOwner = yield* makePostToOwner;
  yield* ensureMailSightTable(sql);
  return Effect.fn("NukoMailSight.look")(function* () {
    const current = yield* settings.getSettings;
    const access = current.nukoSight ? behestReader(current).access : null;
    if (access === null) return yield* forgetMailSight(sql);
    const chief = nukoChief(yield* nukoBotRoster(projections));
    if (chief === undefined || chief.archivedAt !== null || chief.deletedAt !== null) return;
    const reading = yield* readBehestMailboxes(access).pipe(
      Effect.map((mailboxes) => ({ mailboxes })),
      Effect.catch((error) => Effect.succeed({ failed: error.message })),
    );
    if ("mailboxes" in reading && reading.mailboxes.length === 0)
      return yield* forgetMailSight(sql);
    const before = yield* readMailSight(sql);
    const change = judgeMailSight(before, reading, yield* Clock.currentTimeMillis);
    const readBefore = new Map(before.map((row) => [row.source, row.read_ms]));
    const post = (row: SightRow, event: "blind" | "back", text: string) =>
      postToOwner(
        chief.id,
        `mail-sight:${row.source}:${readBefore.get(row.source) ?? 0}:${event}`,
        text,
      );
    for (const row of change.wentBlind) yield* post(row, "blind", wentBlindMessage(row));
    for (const row of change.cameBack) yield* post(row, "back", cameBackMessage(row));
    yield* saveMailSight(sql, change.rows);
  });
});

export const daemon = Layer.effectDiscard(
  makeMailSightLook.pipe(
    Effect.flatMap((look) =>
      forkParked(
        look().pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not check whether the mailboxes can be seen.", { cause }),
          ),
          Effect.repeat(Schedule.spaced("5 minutes")),
        ),
      ),
    ),
  ),
);
