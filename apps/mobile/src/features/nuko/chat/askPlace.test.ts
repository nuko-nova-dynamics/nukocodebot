import { expect, it } from "vite-plus/test";

import { feedGivesWay } from "./askPlace";

const waits = { waits: true };

it("keeps a request in the feed while the end of the chat cannot show it", () => {
  expect(feedGivesWay({ conversations: true, deskShows: true }, waits)).toBe(true);
  expect(feedGivesWay({ conversations: true, deskShows: false }, waits)).toBe(false);
  expect(feedGivesWay({ conversations: false, deskShows: true }, waits)).toBe(false);
});

it("shows an answer the chat already tells only once, wherever the request stood", () => {
  const told = { waits: true, told: true };
  expect(feedGivesWay({ conversations: true, deskShows: false }, told)).toBe(true);
  expect(feedGivesWay({ conversations: false, deskShows: false }, told)).toBe(false);
});
