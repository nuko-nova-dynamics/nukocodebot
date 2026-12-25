import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { deskTakes, desksOnScreen, feedGivesWay } from "./askPlace";

const waits = { waits: true };

it("keeps a request in the feed while the end of the chat cannot show it", () => {
  expect(feedGivesWay({ deskShows: true }, waits)).toBe(true);
  expect(feedGivesWay({ deskShows: false }, waits)).toBe(false);
});

it("leaves a chief's answer in the feed, unless it failed and waits at the end of the chat", () => {
  const answeredBy = { botThreadId: ThreadId.make("chief"), name: "Nico" };
  const closed = { by: "owner" as const };
  expect(deskTakes({ delivery: null })).toBe(true);
  expect(deskTakes({ delivery: "delivered", answeredBy })).toBe(false);
  expect(deskTakes({ delivery: "failed", answeredBy })).toBe(true);
  expect(deskTakes({ delivery: "failed", answeredBy, closed })).toBe(false);
});

it("counts a chat's end as showing until its last screen is gone", () => {
  const first = desksOnScreen.show("chat");
  const second = desksOnScreen.show("chat");
  first();
  expect(desksOnScreen.has("chat")).toBe(true);
  expect(desksOnScreen.has("another")).toBe(false);
  second();
  expect(desksOnScreen.has("chat")).toBe(false);
});

it("shows an answer the chat already tells only once, wherever the request stood", () => {
  const told = { waits: true, told: true };
  expect(feedGivesWay({ deskShows: false }, told)).toBe(true);
});
