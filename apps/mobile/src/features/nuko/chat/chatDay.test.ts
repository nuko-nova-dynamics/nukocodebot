import { describe, expect, it } from "vite-plus/test";

import { nukoLocalDay, nukoMsUntilNextDay } from "./chatDay";

describe("chat day", () => {
  it("moves to the next local day at midnight", () => {
    const lateEvening = new Date(2026, 10, 29, 23, 59, 30).getTime();
    const wait = nukoMsUntilNextDay(lateEvening);
    expect(wait).toBe(30_000);
    expect(nukoLocalDay(lateEvening)).toBe("2026-11-29");
    expect(nukoLocalDay(lateEvening + wait)).toBe("2026-11-30");
  });
});
