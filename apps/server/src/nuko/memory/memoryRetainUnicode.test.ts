import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { memoryEngines } from "./BotMemory.ts";
import type { MemorySettings } from "./config.ts";
import type { ChatLine } from "./engines.ts";

const bot = ThreadId.make("fixture-unicode-retain");
const url = new URL("https://retain-unicode-fixture.invalid/");
const own = `nuko-bot-${bot}`;
const workspace = "fixture-workspace";
const userPeer = "fixture-owner";
const peer = `bot-${bot}`;
const graphitiPath = "/v1/episodes";
const workspaces = "/v3/workspaces";
const workspacePath = `${workspaces}/${workspace}`;
const messages = `${workspacePath}/sessions/chat-${bot}/messages`;
const at = "2026-12-04T10:00:00.000Z";
const pad = (length: number) => "Exhibit description. ".repeat(length).slice(0, length);

function variants(limit: number) {
  return [
    {
      label: "pair split by ellipsis budget",
      input: `${pad(limit - 2)}😀x`,
      expected: `${pad(limit - 2)}…`,
    },
    { label: "ASCII cap", input: pad(limit + 2), expected: `${pad(limit - 1)}…` },
    {
      label: "short unmodified",
      input: "Gallery label: colección 😀",
      expected: "Gallery label: colección 😀",
    },
    {
      label: "whole pair fits before ellipsis",
      input: `${pad(limit - 3)}😀xy`,
      expected: `${pad(limit - 3)}😀…`,
    },
    {
      label: "whole pair ends exactly at cap",
      input: `${pad(limit - 2)}😀`,
      expected: `${pad(limit - 2)}😀`,
    },
  ];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

it.effect.each([
  { name: "graphiti", author: "julio", limit: 12_000 },
  { name: "graphiti", author: "bot", limit: 4_000 },
  { name: "honcho", author: "julio", limit: 20_000 },
] as const)("retains a valid Unicode prefix through $name for $author", ({ name, author, limit }) =>
  Effect.gen(function* () {
    const isGraphiti = name === "graphiti";
    const settings: MemorySettings = isGraphiti
      ? { graphiti: { url } }
      : { honcho: { url, workspace, userPeer } };
    const cases = variants(limit);
    const lines: readonly ChatLine[] = cases.map(({ input }, index) => ({
      id: `fixture-observation-${index}`,
      author,
      text: input,
      at,
    }));
    expect(lines.every(({ text }) => text.isWellFormed())).toBe(true);

    const calls: { path: string; raw: string }[] = [];
    const batches: { id: unknown; label: unknown; text: string }[][] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const uri = new URL(request.url);
      if (request.method !== "POST" || uri.origin !== url.origin) {
        throw new Error("Unexpected Unicode retention fixture request");
      }
      const path = uri.pathname + uri.search;
      const raw = await request.text();
      const value: unknown = JSON.parse(raw);
      calls.push({ path, raw });

      if (isGraphiti && path === graphitiPath) {
        if (!isRecord(value) || typeof value.body !== "string") {
          throw new Error("Missing Graphiti retention body");
        }
        batches.push([{ id: value.id, label: value.group, text: value.body }]);
        return batches.length === 1
          ? Response.json({}, { status: 503 })
          : Response.json({ added: true });
      }
      if (!isGraphiti && path === `${messages}/list?size=${cases.length}`) {
        return Response.json({ items: [] });
      }
      if (!isGraphiti && path === messages) {
        if (!isRecord(value) || !Array.isArray(value.messages)) {
          throw new Error("Missing Honcho retention body");
        }
        batches.push(
          value.messages.map((entry: unknown) => {
            if (
              !isRecord(entry) ||
              !isRecord(entry.metadata) ||
              typeof entry.content !== "string"
            ) {
              throw new Error("Invalid Honcho retention row");
            }
            return {
              id: entry.metadata.nuko_message_id,
              label: entry.peer_id,
              text: entry.content,
            };
          }),
        );
        return Response.json({}, { status: batches.length === 1 ? 503 : 200 });
      }
      if (
        !isGraphiti &&
        [workspaces, `${workspacePath}/peers`, `${workspacePath}/sessions`].includes(path)
      ) {
        return Response.json({});
      }
      throw new Error("Unexpected retention fixture route");
    };

    const observe = memoryEngines(settings)[0]?.observe;
    if (observe === undefined) throw new Error("Fixture requires an observing engine");
    const deliver = observe(bot, lines).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    // A re-offer drains the same pending write. Accepted replay and its old timer add no writes.
    yield* deliver;
    expect(batches).toHaveLength(1);
    yield* deliver;
    const settledCalls = calls.length;
    yield* deliver;
    yield* TestClock.adjust("30 seconds");
    expect(calls).toHaveLength(settledCalls);

    const writePath = isGraphiti ? graphitiPath : messages;
    const writes = calls.filter(({ path }) => path === writePath);
    expect(writes[0]?.raw === writes[1]?.raw).toBe(true);
    expect(calls.map(({ path }) => path)).toEqual(
      isGraphiti
        ? Array.from({ length: cases.length + 1 }, () => graphitiPath)
        : [
            workspaces,
            `${workspacePath}/peers`,
            `${workspacePath}/peers`,
            `${workspacePath}/sessions`,
            `${messages}/list?size=${cases.length}`,
            messages,
            `${messages}/list?size=${cases.length}`,
            messages,
          ],
    );

    const sent = batches.slice(1).flat();
    const prefix = isGraphiti ? (author === "julio" ? "Julio: " : "Bot: ") : "";
    expect(sent.map(({ id, label }) => ({ id, label }))).toEqual(
      lines.map(({ id }) => ({
        id,
        label: isGraphiti ? own : author === "julio" ? userPeer : peer,
      })),
    );
    expect(
      sent.map(({ text }, index) => ({
        label: cases[index]?.label,
        validScalars: text.isWellFormed(),
        gotExactText: text === prefix + cases[index]?.expected,
        length: text.length,
      })),
    ).toEqual(
      cases.map(({ label, expected }) => ({
        label,
        validScalars: true,
        gotExactText: true,
        length: prefix.length + expected.length,
      })),
    );
  }),
);

it.effect("keeps Graphiti's explicit save well-formed without losing its expiry suffix", () =>
  Effect.gen(function* () {
    const until = "2027-01-15";
    const suffix = ` (until ${until})`;
    const prefix = pad(12_000 - suffix.length - 2);
    const note = `${prefix}😀x`;
    const expected = `${prefix}…${suffix}`;
    const sent: { id: unknown; group: unknown; source: unknown; author: unknown; text: string }[] =
      [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== new URL(graphitiPath, url).href || request.method !== "POST") {
        throw new Error("Unexpected explicit save fixture request");
      }
      const payload: unknown = await request.json();
      if (!isRecord(payload) || typeof payload.body !== "string") {
        throw new Error("Invalid explicit save body");
      }
      sent.push({
        id: payload.id,
        group: payload.group,
        source: payload.source,
        author: payload.author,
        text: payload.body,
      });
      return Response.json({ added: true });
    };
    const save = memoryEngines({ graphiti: { url } })[0]?.save;
    if (save === undefined) throw new Error("Fixture requires a Graphiti save");
    const cases = ["unformatted", "preformatted"] as const;
    for (const label of cases) {
      yield* save(
        bot,
        "own",
        label === "preformatted" ? note + suffix : note,
        undefined,
        label,
        until,
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }
    expect(
      sent.map(({ text, ...metadata }) => ({
        ...metadata,
        validScalars: text.isWellFormed(),
        exactContent: text === expected,
        length: text.length,
      })),
    ).toEqual(
      cases.map((label) => ({
        id: `saved-${bot}-${label}`,
        group: own,
        source: "text",
        author: bot,
        validScalars: true,
        exactContent: true,
        length: 11_999,
      })),
    );
  }),
);
