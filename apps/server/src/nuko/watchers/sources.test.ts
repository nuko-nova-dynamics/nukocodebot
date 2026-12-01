import { assert, it } from "@effect/vitest";

import { eventMatches, readBehest, readGithub } from "./sources.ts";

const issue = (number: number, updatedAt: string, fields: Record<string, unknown> = {}) => ({
  number,
  updated_at: updatedAt,
  title: `Item ${number}`,
  state: "open",
  user: { login: "octo" },
  labels: [{ name: "bug" }],
  comments: 1,
  html_url: `https://github.com/acme/app/issues/${number}`,
  ...fields,
});

it("reads GitHub activity once, oldest first, even when two updates share a second", () => {
  const start = {
    type: "github" as const,
    repos: { "acme/app": { since: "2026-12-01T10:00:00Z", seen: [] } },
  };
  const first = readGithub(
    start,
    "acme/app",
    JSON.stringify([
      issue(1, "2026-12-01T10:00:05Z"),
      issue(2, "2026-12-01T10:00:05Z", {
        pull_request: { merged_at: null },
        title: "x".repeat(400),
      }),
    ]),
  );
  assert.deepStrictEqual(
    first.events.map(({ event }) => [event.id, event.type]),
    [
      ["github:acme/app#1@2026-12-01T10:00:05Z", "issue"],
      ["github:acme/app#2@2026-12-01T10:00:05Z", "pull_request"],
    ],
  );
  assert.strictEqual(String(first.events[1]!.event.title).length, 301);
  // GitHub's `since` includes that second, so the same items come back next time.
  const second = readGithub(
    first.cursor as typeof start,
    "acme/app",
    JSON.stringify([issue(2, "2026-12-01T10:00:05Z"), issue(3, "2026-12-01T10:00:09Z")]),
  );
  assert.deepStrictEqual(
    second.events.map(({ event }) => event.number),
    [3],
  );
});

it("reads Behest events with the cursor each one leaves", () => {
  const read = readBehest(
    JSON.stringify({
      events: [
        {
          id: "evt_1",
          seq: 41,
          at: 1764583200000,
          type: "mail.arrived",
          mailboxId: "mbx_1",
          threadId: "thr_1",
          payload: { from: "a@example.com", subject: "Lunch?", trustedSender: false },
        },
      ],
      cursor: 44,
    }),
  );
  assert.strictEqual(read.events[0]!.event.id, "behest:evt_1");
  assert.strictEqual(read.events[0]!.event.at, "2025-12-01T10:00:00.000Z");
  assert.deepStrictEqual(read.events[0]!.cursor, { type: "behest", after: 41 });
  assert.deepStrictEqual(read.cursor, { type: "behest", after: 44 });
});

it("filters an event with the webhook filter language, reading it as the body", () => {
  const event = { id: "behest:evt_2", source: "behest" as const, type: "triage.matched", at: "" };
  assert.isTrue(
    eventMatches([{ path: "body.type", op: "equals", value: "triage.matched" }], event),
  );
  assert.isFalse(eventMatches([{ path: "body.type", op: "equals", value: "mail.arrived" }], event));
  assert.isTrue(eventMatches([], event));
});
