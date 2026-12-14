import { nukoEmptySidebarLayout } from "@t3tools/client-runtime/nuko/bot-roster";
import { describe, expect, it } from "vite-plus/test";

import { nukoLayoutStamp, nukoShownLayout } from "./botRoster";

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-01T11:00:00.000Z";

const layoutAt = (updatedAt: string) => nukoEmptySidebarLayout(updatedAt);

describe("nukoShownLayout", () => {
  it("shows this phone's edit until a server holds one as new or newer", () => {
    const server = layoutAt(T0);
    const local = layoutAt(T1);
    expect(nukoShownLayout(server, local)).toBe(local);
    expect(nukoShownLayout(null, local)).toBe(local);
    const echo = layoutAt(T1);
    expect(nukoShownLayout(echo, local)).toBe(echo);
    expect(nukoShownLayout(server, null)).toBe(server);
  });
});

describe("nukoLayoutStamp", () => {
  it("stamps after a layout made on a clock ahead of this one", () => {
    expect(nukoLayoutStamp(new Date(T0), layoutAt(T1))).toBe("2026-12-01T11:00:00.001Z");
    expect(nukoLayoutStamp(new Date(T1), layoutAt(T0))).toBe(T1);
    expect(nukoLayoutStamp(new Date(T0), null)).toBe(T0);
  });
});
