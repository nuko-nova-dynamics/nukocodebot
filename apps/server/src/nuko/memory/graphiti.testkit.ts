// oxlint-disable effecttsgo/node-builtin-import -- Serve Graphiti responses on a loopback socket.
import * as Effect from "effect/Effect";
import * as NodeHttp from "node:http";

import { readGraphitiConfig } from "./config.ts";

interface Episode {
  readonly group: string;
  readonly id: string;
  readonly body: string;
  readonly source: string;
  readonly description: string;
  readonly author: string;
  readonly scope?: Readonly<Record<string, string>> | undefined;
  readonly source_label?: string | undefined;
  readonly at: string;
}

async function startGraphiti() {
  const searches: { group: string; query: string; limit: number }[] = [];
  const episodes: Episode[] = [];
  const deletes: { group: string; id: string }[] = [];
  const ends: { group: string; uuid: string; reason: string }[] = [];
  const facts = new Map<string, object[]>([
    [
      "nuko-bot-bot-acme",
      [
        {
          fact: "The deploy target is Fly.io.",
          valid_at: "2026-11-01T15:00:00+00:00",
          invalid_at: "2026-11-20T00:00:00+00:00",
          created_at: "2026-11-29T07:54:44+00:00",
        },
        {
          uuid: "edge-railway",
          fact: "The deploy target is Railway.",
          valid_at: "2026-11-20T00:00:00+00:00",
          invalid_at: null,
          created_at: "2026-11-29T07:54:55+00:00",
        },
      ],
    ],
    [
      "nuko-shared",
      [
        {
          fact: "Releases ship on Thursdays.",
          valid_at: null,
          invalid_at: null,
          created_at: "2026-11-28T10:00:00+00:00",
          authors: ["bot-other"],
        },
      ],
    ],
    [
      "nuko-bot-bot-other",
      [
        {
          fact: "Tom booked the plumber.",
          valid_at: null,
          invalid_at: "2026-11-27T00:00:00+00:00",
          created_at: "2026-11-26T10:00:00+00:00",
        },
      ],
    ],
  ]);
  let mode: "up" | "down" | "stalled" = "up";
  // Graphiti turns an episode into facts later; a test can hold that to see an unindexed save.
  let indexing = true;
  const { promise: requested, resolve: markRequested } = Promise.withResolvers<void>();
  const episodeWaiters: (() => void)[] = [];
  const server = NodeHttp.createServer(async (request, response) => {
    if (mode === "down") {
      request.socket.destroy();
      return;
    }
    if (request.headers.authorization !== "Bearer test-fixture") {
      response.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    markRequested();
    if (mode === "stalled") return;
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/search") {
      searches.push(body);
      response.end(JSON.stringify({ facts: facts.get(body.group) ?? [] }));
      return;
    }
    if (request.url === "/v1/facts/end") {
      ends.push(body);
      response.end(JSON.stringify({ ended: true }));
      return;
    }
    if (request.url === "/v1/episodes/delete") {
      deletes.push(body);
      const index = episodes.findIndex(({ group, id }) => group === body.group && id === body.id);
      if (index !== -1) episodes.splice(index, 1);
      const groupFacts = facts.get(body.group);
      if (groupFacts !== undefined) {
        facts.set(
          body.group,
          groupFacts.filter((entry) => {
            const eps = (entry as { readonly episodes?: ReadonlyArray<string> }).episodes;
            return eps === undefined || !eps.includes(body.id) || eps.length > 1;
          }),
        );
      }
      response.end(JSON.stringify({ deleted: true }));
      return;
    }
    // The service skips an episode id it already holds.
    const held = episodes.some(({ group, id }) => group === body.group && id === body.id);
    if (!held) {
      episodes.push(body);
      if (indexing && body.source === "text") {
        const groupFacts = facts.get(body.group) ?? [];
        groupFacts.push({
          fact: String(body.body).replace(
            /^(?:A Nuko bot|The Nuko bot “.*?”) shared this with every bot: /su,
            "",
          ),
          valid_at: body.at,
          invalid_at: null,
          created_at: body.at,
          episodes: [body.id],
          ...(body.scope ? { scopes: [body.scope] } : {}),
          ...(body.source_label ? { sources: [body.source_label] } : {}),
        });
        facts.set(body.group, groupFacts);
      }
    }
    response.end(JSON.stringify({ added: !held }));
    for (const wake of episodeWaiters.splice(0)) wake();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP server.");
  const config = readGraphitiConfig({
    NUKO_GRAPHITI_URL: `http://127.0.0.1:${address.port}`,
    NUKO_GRAPHITI_API_KEY: "test-fixture",
  });
  if (config === undefined) throw new Error("Expected Graphiti configuration.");
  return {
    config,
    searches,
    episodes,
    deletes,
    ends,
    facts,
    /** Settles when the first request reaches the server. */
    requested,
    /** Settles when the next episode write is answered. */
    nextEpisode: () => new Promise<void>((resolve) => episodeWaiters.push(resolve)),
    setMode: (next: typeof mode) => {
      mode = next;
    },
    /** While false, saved episodes are held but not turned into facts. */
    setIndexing: (next: boolean) => {
      indexing = next;
    },
    [Symbol.asyncDispose]: () => {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    },
  };
}

/** A fake of Nuko's Graphiti service that holds episodes and answers searches from `facts`. */
export const graphitiFixture = Effect.acquireDisposable(Effect.promise(startGraphiti));
