import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParkedFiber } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { ownerWords } from "../owner.ts";
import { DAY_MS, tellChief } from "../tellChief.ts";
import { NukoBotSecretReader } from "./secretReader.ts";

export const tellPagingBroken = Effect.fn("NukoPaging.tellBroken")(function* (
  sql: SqlClient.SqlClient,
  why: string,
) {
  const owner = ownerWords();
  return yield* tellChief(sql, {
    subject: `paging:${why}`,
    summary: `Urgent pages to ${owner.name} do not work on this server: ${why}.`,
    details: `A Bot's urgent message here does not page ${owner.name} through Sidetone until this is fixed. Fix it if you can, or tell ${owner.name} what is needed.`,
    nowMs: yield* Clock.currentTimeMillis,
    everyMs: DAY_MS,
  });
});

export const checkPaging = Effect.fn("NukoPaging.check")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  if (settings.nukoUrgentSidetoneSecret === "") return;
  const read = yield* (yield* NukoBotSecretReader)(settings.nukoUrgentSidetoneSecret).pipe(
    Effect.result,
  );
  if (read._tag === "Failure") yield* tellPagingBroken(sql, read.failure.why);
});

export const pagingCheckDaemon = Layer.effectDiscard(
  forkParkedFiber(
    checkPaging().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Nuko could not check urgent paging.", { cause }),
      ),
      Effect.repeat(Schedule.spaced("1 day")),
    ),
  ),
);
