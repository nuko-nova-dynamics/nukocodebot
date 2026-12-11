import { assert, it } from "@effect/vitest";

import {
  behestAccess,
  eventMatches,
  githubItemSemanticDigest,
  readBehest,
  readGithub,
  type WatchCursor,
} from "./sources.ts";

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

it("finds Behest's token on its MCP server, by name or by host", () => {
  const server = (url: string, value: string) => ({
    enabled: true,
    transport: {
      type: "http" as const,
      url,
      headers: [{ name: "authorization", value, sensitive: true }],
    },
  });
  assert.deepStrictEqual(behestAccess({ mail: server("https://atmybehest.com/mcp", "pm_1") }), {
    apiBase: "https://atmybehest.com/api",
    authorization: "Bearer pm_1",
  });
  assert.deepStrictEqual(
    behestAccess({ behest: server("https://mail.example.com/mcp", "") }),
    null,
  );
  // A named server with no usable token does not hide one saved on another Behest entry.
  assert.deepStrictEqual(
    behestAccess({
      behest: server("https://atmybehest.com/mcp", "Bearer ${BEHEST}"),
      mail: server("https://atmybehest.com/mcp", "Bearer pm_2"),
    }),
    { apiBase: "https://atmybehest.com/api", authorization: "Bearer pm_2" },
  );
});

it("suppresses GitHub issue updated_at-only churn, hashes all /issues fields, never suppresses PR items, and preserves LRU order with prefixed keys", () => {
  const start: Extract<WatchCursor, { type: "github" }> = {
    type: "github",
    repos: { "acme/app": { since: "2026-12-01T10:00:00Z", seen: [] } },
  };
  const issueBase = issue(10, "2026-12-01T10:01:00Z", {
    body: "Initial bug report",
    state_reason: null,
    draft: false,
    locked: false,
    assignees: [{ login: "alice" }],
    milestone: { id: 1, number: 2, title: "v1", state: "open" },
  });
  const first = readGithub(start, "acme/app", JSON.stringify([issueBase]));
  assert.lengthOf(first.events, 1);
  assert.isDefined((first.cursor as typeof start).repos["acme/app"]?.digests?.["issue:10"]);

  // Pure updated_at bump with identical semantic fields on an issue -> 0 events, cursor advances.
  const noisy = readGithub(
    first.cursor as typeof start,
    "acme/app",
    JSON.stringify([{ ...issueBase, updated_at: "2026-12-01T10:05:00Z" }]),
  );
  assert.lengthOf(noisy.events, 0);
  assert.strictEqual(
    (noisy.cursor as typeof start).repos["acme/app"]?.since,
    "2026-12-01T10:05:00Z",
  );

  // Every actionable /issues field change invalidates the digest and emits an event.
  const semanticMutations: ReadonlyArray<Record<string, unknown>> = [
    { title: "Renamed issue" },
    { body: "Edited bug description" },
    { state: "closed" },
    { state_reason: "not_planned" },
    { draft: true },
    { locked: true },
    { assignees: [{ login: "bob" }] },
    { milestone: { id: 2, number: 3, title: "v2", state: "open" } },
    { labels: [{ name: "bug" }, { name: "urgent" }] },
    { comments: 2 },
  ];
  const baseDigest = githubItemSemanticDigest(issueBase);
  for (const [index, mutation] of semanticMutations.entries()) {
    const mutated = {
      ...issueBase,
      ...mutation,
      updated_at: `2026-12-01T10:${String(10 + index).padStart(2, "0")}:00Z`,
    };
    assert.notStrictEqual(githubItemSemanticDigest(mutated), baseDigest);
    const read = readGithub(noisy.cursor as typeof start, "acme/app", JSON.stringify([mutated]));
    assert.lengthOf(read.events, 1);
  }

  // PR items (item.pull_request !== undefined) must NEVER be suppressed on updated_at changes
  // because GET repos/{repo}/issues omits PR-only fields (headSha, reviews, checks).
  const prItem = issue(20, "2026-12-01T11:00:00Z", {
    pull_request: { merged_at: null },
  });
  const prFirst = readGithub(noisy.cursor as typeof start, "acme/app", JSON.stringify([prItem]));
  assert.lengthOf(prFirst.events, 1);
  const prUpdated = readGithub(
    prFirst.cursor as typeof start,
    "acme/app",
    JSON.stringify([{ ...prItem, updated_at: "2026-12-01T11:05:00Z" }]),
  );
  assert.lengthOf(prUpdated.events, 1);

  // Prefixed keys ("issue:<num>") keep LRU insertion order instead of JS numeric key sorting,
  // so a recently active low-numbered issue (#1) is NOT evicted when 200 higher-numbered issues appear.
  let lruCursor = start;
  const oldHighIssues = Array.from({ length: 200 }, (_, idx) =>
    issue(
      100 + idx,
      `2026-12-02T00:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}Z`,
    ),
  );
  lruCursor = readGithub(lruCursor, "acme/app", JSON.stringify(oldHighIssues))
    .cursor as typeof start;
  // Low-numbered issue updated last must stay in digests while the oldest entry is evicted.
  const withIssueOne = readGithub(
    lruCursor,
    "acme/app",
    JSON.stringify([issue(1, "2026-12-02T05:00:00Z")]),
  );
  const digests = (withIssueOne.cursor as typeof start).repos["acme/app"]?.digests ?? {};
  assert.isDefined(digests["issue:1"]);
  assert.isUndefined(digests["issue:100"]);
});
