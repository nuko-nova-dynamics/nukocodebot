import { assert, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { morningBriefRunText, morningBriefText } from "../morningBrief.ts";
import { boxSpendLine, localYesterday, readYesterdayBoxSpend } from "./brief.ts";
import { boxStore } from "./store.ts";
import { ensureUsageTables, recordObservation } from "./usage.ts";

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const localYesterdayMidnight = (ms: number) => {
  // oxlint-disable-next-line effecttsgo/global-date -- Independent local midnight fixture.
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - 1);
  return date.getTime();
};

const HOUR = 3_600_000;

it("says yesterday's boxes in one line, and nothing when there were none", () => {
  expect(boxSpendLine({ boxes: 5, boxHours: 7.2, usd: 0.2613 })).toBe(
    "Boxes yesterday: 5 boxes, 7.2 box-hours, $0.26.",
  );
  expect(boxSpendLine({ boxes: 1, boxHours: 0, usd: 0.1056 })).toBe(
    "Boxes yesterday: 1 box, 0.0 box-hours, $0.11.",
  );
  expect(boxSpendLine({ boxes: 0, boxHours: 0, usd: 0 })).toBeNull();
  expect(boxSpendLine({ boxes: 1, boxHours: 0.01, usd: 0.001 })).toBeNull();
  expect(boxSpendLine(null)).toBeNull();
});

it("slices yesterday in the given time zone instead of hardcoding Miami", () => {
  // 08:00 UTC on Dec 9 is 3:00 AM ET (Dec 9) and 5:00 PM JST (Dec 9).
  const now = Date.parse("2026-12-09T08:00:00.000Z");
  const ny = localYesterday(now, DateTime.zoneMakeNamedUnsafe("America/New_York"));
  expect(iso(ny.fromMs)).toBe("2026-12-08T05:00:00.000Z");
  expect(iso(ny.toMs)).toBe("2026-12-09T05:00:00.000Z");

  // In Tokyo (UTC+9), yesterday is Dec 8 00:00 to Dec 9 00:00 JST (Dec 7 15:00 to Dec 8 15:00 UTC).
  const tokyo = localYesterday(now, DateTime.zoneMakeNamedUnsafe("Asia/Tokyo"));
  expect(iso(tokyo.fromMs)).toBe("2026-12-07T15:00:00.000Z");
  expect(iso(tokyo.toMs)).toBe("2026-12-08T15:00:00.000Z");

  // Midnight spring-forward in America/Santiago (Sep 6, 2026 starts at 01:00 CLST / 04:00 UTC):
  // yesterday (Sep 5) must still start at 00:00 CLT (04:00 UTC), not 01:00 CLT.
  const santiago = localYesterday(
    Date.parse("2026-09-06T12:00:00.000Z"),
    DateTime.zoneMakeNamedUnsafe("America/Santiago"),
  );
  expect(iso(santiago.fromMs)).toBe("2026-09-05T04:00:00.000Z");
  expect(iso(santiago.toMs)).toBe("2026-09-06T04:00:00.000Z");

  // Late-evening spring-forward in America/Nuuk (Mar 27, 2027 skips 22:00-23:00 -> 23h day):
  // at 23:30 WGST on Mar 28 (Mar 29 00:30 UTC), yesterday is Mar 27 02:00 UTC to Mar 28 01:00 UTC.
  const nuuk = localYesterday(
    Date.parse("2027-03-29T00:30:00.000Z"),
    DateTime.zoneMakeNamedUnsafe("America/Nuuk"),
  );
  expect(iso(nuuk.fromMs)).toBe("2027-03-27T02:00:00.000Z");
  expect(iso(nuuk.toMs)).toBe("2027-03-28T01:00:00.000Z");
});

it.effect("puts yesterday's box spend in the brief, and keeps it when the run finds nothing", () =>
  Effect.gen(function* () {
    const sql = yield* boxStore;
    yield* ensureUsageTables(sql);
    const now = Date.parse("2026-12-09T13:00:00.000Z");
    const from = localYesterdayMidnight(now);
    // Ran from 10:00 to 12:00 UTC yesterday, then slept; created at the start of yesterday.
    const shape = { vcpus: 4, memMib: 8192, diskGib: 40, metadata: {} };
    yield* recordObservation(
      sql,
      {
        id: "m_a",
        name: "a",
        state: "running",
        ...shape,
        createdAt: iso(from),
        runStartedAt: iso(from + 5 * HOUR),
        updatedAt: null,
      },
      from + 6 * HOUR,
    );
    yield* recordObservation(
      sql,
      {
        id: "m_a",
        name: "a",
        state: "suspended",
        ...shape,
        createdAt: iso(from),
        runStartedAt: null,
        updatedAt: iso(from + 7 * HOUR),
      },
      from + 7.1 * HOUR,
    );
    yield* TestClock.setTime(now);
    const spend = yield* readYesterdayBoxSpend(sql, now, true);
    // Without the watcher only this server's ledger boxes count, and this box is not one.
    expect(yield* readYesterdayBoxSpend(sql, now, false)).toBeNull();
    assert.isNotNull(spend);
    expect(spend?.boxes).toBe(1);
    expect(spend?.boxHours).toBeCloseTo(2, 6);
    // 2 h * $0.034 + 24 h * $0.0044.
    expect(spend?.usd).toBeCloseTo(0.068 + 0.1056, 6);
    const prompt = morningBriefRunText({
      now: iso(now),
      since: null,
      bots: [],
      routines: [],
      lastNight: null,
      boxSpend: spend,
    });
    assert.include(prompt, "\nBoxes yesterday: 1 box, 2.0 box-hours, $0.17.\n");
    expect(morningBriefText({ kind: "nothing", text: "" }, prompt)).toContain(
      "Boxes yesterday: 1 box, 2.0 box-hours, $0.17.",
    );
    // A brief that already has it does not get it twice.
    const brief = "Done:\n- x\nBoxes yesterday: 1 box, 2.0 box-hours, $0.17.";
    expect(morningBriefText({ kind: "attention", text: brief }, prompt)).toBe(brief);
    // A reworded or wrong line gives way to the server's total.
    const wrong = "Done:\n- x\n- **Boxes yesterday:** about $1.\n- **Boxes yesterday**: $2";
    expect(morningBriefText({ kind: "attention", text: wrong }, prompt)).toBe(
      "Done:\n- x\nBoxes yesterday: 1 box, 2.0 box-hours, $0.17.",
    );
    // A reply that was only a box line is sent as a quiet day, with the server's line.
    expect(morningBriefText({ kind: "attention", text: "_Boxes yesterday_: $9" }, prompt)).toBe(
      morningBriefText({ kind: "nothing", text: "" }, prompt),
    );
    // A failed run that wrote only a box line still says it failed.
    expect(morningBriefText({ kind: "failed", text: "Boxes yesterday: $9" }, prompt)).toBe(
      "The brief's run failed before it wrote a brief.\nBoxes yesterday: 1 box, 2.0 box-hours, $0.17.",
    );
    // No boxes: no line and no instruction.
    const none = morningBriefRunText({
      now: "x",
      since: null,
      bots: [],
      routines: [],
      lastNight: null,
    });
    assert.notInclude(none, "Boxes yesterday");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
