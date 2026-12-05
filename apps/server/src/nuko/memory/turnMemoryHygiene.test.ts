// @effect-diagnostics nodeBuiltinImport:off -- Serve Hindsight and Graphiti responses on a loopback socket.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as BotMemory from "./BotMemory.ts";
import { standbyReplyPrompt } from "../standby/replyPrompt.ts";
import { invalidateTurnRecallCache, type MemoryEngine } from "./engines.ts";
import {
  attachExpiryStore,
  expiryForEpisodes,
  expiryForRecalledMemory,
  recordMemoryExpiry,
  removeMemoryExpiryBySaveId,
  resetMemoryExpiriesForTest,
} from "./expiries.ts";
import { graphitiEngine, graphitiSaveEpisodeId } from "./graphiti.ts";
import { hindsightEngine, recallBanks } from "./hindsight.ts";
import { formatWithUntil, isoDayEndMs, staleness, stalenessDeadlineMs } from "./hygiene.ts";
import { holdsSecret, holdsSecretValue, maskSecretsIn } from "./secrets.ts";
import { isTrivialTurnQuery, makeTurnMemory } from "./turnMemory.ts";

const threadId = ThreadId.make("bot-hygiene");
const otherThreadId = ThreadId.make("bot-other-hygiene");

afterEach(() => {
  resetMemoryExpiriesForTest();
});

const julioMessage = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "user" as const,
  creationSource: "web" as const,
});

const wakeMessage = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "agent" as const,
  creationSource: "server" as const,
  notification: {
    source: { kind: "system" as const },
    outcome: "completed" as const,
    summary: "wake",
  },
});

const interThreadMessage = (id: string, text: string) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text,
  runId: null,
  streaming: false,
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  senderThreadId: otherThreadId,
});

const withMockServer = (
  handler: (req: { method: string; url: string; body: unknown }) => {
    status?: number;
    body: unknown;
  },
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const requests: Array<{ method: string; url: string; body: unknown }> = [];
      const server = NodeHttp.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = raw === "" ? undefined : JSON.parse(raw);
          const entry = { method: req.method ?? "GET", url: req.url ?? "/", body };
          requests.push(entry);
          const reply = handler(entry);
          res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
          res.end(JSON.stringify(reply.body));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as NodeNet.AddressInfo;
      return { server, url: new URL(`http://127.0.0.1:${port}/`), requests };
    }),
    ({ server }) =>
      Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );

describe("turnMemory hygiene", () => {
  it("recognizes trivial acknowledgements and keeps real queries", () => {
    for (const trivial of ["ok", "Thanks!", "  LGTM. ", "Sí!", "sounds good", "go ahead"]) {
      expect(isTrivialTurnQuery(trivial)).toBe(true);
    }
    for (const real of [
      "ok deploy staging now",
      "check PR 266",
      "Coffee?",
      "thanks, what is left?",
    ]) {
      expect(isTrivialTurnQuery(real)).toBe(false);
    }
  });

  it.effect.each([
    ["nunca", "affirmative first"],
    ["nunca", "negative first"],
    ["jamás", "affirmative first"],
    ["jamás", "negative first"],
  ] as const)(
    "retains opposite Spanish memory claims in the turn prompt: %s, %s",
    ([negation, rank]) =>
      Effect.gen(function* () {
        const positive = "Ana recibe avisos del informe los viernes.";
        const negative = `Ana ${negation} recibe avisos del informe los viernes.`;
        const duplicate = "ANA recibe avisos del informe los viernes (true since 2026-12-01)";
        const ordered =
          rank === "affirmative first"
            ? ([positive, negative] as const)
            : ([negative, positive] as const);
        const engine = (
          name: MemoryEngine["name"],
          ...lines: ReadonlyArray<string>
        ): MemoryEngine => ({
          name,
          recall: () =>
            Effect.succeed({
              groups: [lines.map((text) => ({ engine: name, memory: "own", text }))],
              unavailable: [],
              down: false,
            }),
        });
        const turnMemory = makeTurnMemory(
          {},
          {
            engines: [engine("hindsight", ordered[0], duplicate), engine("graphiti", ordered[1])],
          },
        );
        const message = julioMessage(
          "spanish-notice",
          "¿Ana recibe avisos del informe de los viernes?",
        );
        const prompt = yield* turnMemory(threadId, message, [message], "Base prompt");
        expect(prompt.split("\n").filter((line) => line.startsWith('"'))).toEqual(
          ordered.map((text) => JSON.stringify(text)),
        );
      }),
  );

  it.effect("skips pre-turn recall on trivial replies while still observing them", () =>
    Effect.gen(function* () {
      let recalls = 0;
      const observed: string[] = [];
      const engine: MemoryEngine = {
        name: "honcho",
        recall: () => {
          recalls += 1;
          return Effect.succeed({ groups: [], unavailable: [], down: false });
        },
        observe: (_bot, lines) =>
          Effect.sync(() => {
            observed.push(...lines.map((line) => line.text));
          }),
      };
      const turnMemory = makeTurnMemory({}, { engines: [engine], background: (write) => write });
      const msg = julioMessage("m-1", "Thanks!");
      expect(yield* turnMemory(threadId, msg, [msg], "Prompt")).toBe("Prompt");
      expect(recalls).toBe(0);
      expect(observed).toEqual(["Thanks!"]);
    }),
  );

  it.effect(
    "opens the circuit breaker from failure completion, ignores stale successes, and allows one probe",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        let down = true;
        let gate = yield* Deferred.make<void>();
        const staleGate = yield* Deferred.make<void>();
        let firstCall = true;
        const engine: MemoryEngine = {
          name: "hindsight",
          recall: () =>
            Effect.gen(function* () {
              calls += 1;
              if (firstCall) {
                firstCall = false;
                yield* Deferred.await(staleGate);
                return {
                  groups: [[{ engine: "hindsight", memory: "own", text: "Stale success." }]],
                  unavailable: [],
                  down: false,
                };
              }
              yield* Deferred.await(gate);
              return down
                ? { groups: [], unavailable: ["hindsight"], down: true }
                : {
                    groups: [[{ engine: "hindsight", memory: "own", text: "Recovered fact." }]],
                    unavailable: [],
                    down: false,
                  };
            }),
        };

        // 4 overlapping failures take 2s before completing; a 5th started before the breaker opened
        // arrives 2s later and must NOT extend cooldown past 60s from the 4th failure.
        const lateFailGate = yield* Deferred.make<void>();
        let lateAssigned = false;
        const origRecall = engine.recall;
        const patchedEngine: MemoryEngine = {
          ...engine,
          recall: (scope, query, budget) => {
            if (!firstCall && !lateAssigned && query === "Late failure") {
              lateAssigned = true;
              return Effect.gen(function* () {
                calls += 1;
                yield* Deferred.await(lateFailGate);
                return { groups: [], unavailable: ["hindsight"], down: true };
              });
            }
            return origRecall(scope, query, budget);
          },
        };
        const patchedTurnMemory = makeTurnMemory({}, { engines: [patchedEngine] });

        // Start a request that will succeed only after the breaker has opened.
        const staleFiber = yield* patchedTurnMemory(
          threadId,
          julioMessage("stale", "Early query"),
          [],
          "Prompt",
        ).pipe(Effect.forkChild);
        const lateFailFiber = yield* patchedTurnMemory(
          threadId,
          julioMessage("late-fail", "Late failure"),
          [],
          "Prompt",
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        const fibers = yield* Effect.forEach([1, 2, 3, 4], (i) =>
          patchedTurnMemory(threadId, julioMessage(`d-${i}`, `Question ${i}`), [], "Prompt").pipe(
            Effect.forkChild,
          ),
        );
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(gate, undefined);
        yield* Effect.forEach(fibers, Fiber.join);
        expect(calls).toBe(6);

        // Stale success + late pre-open failure finish 2s after the breaker opened.
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(staleGate, undefined);
        yield* Deferred.succeed(lateFailGate, undefined);
        yield* Fiber.join(staleFiber);
        yield* Fiber.join(lateFailFiber);

        // 57s later (59s after the 4th failure): breaker must still be open.
        yield* TestClock.adjust("57 seconds");
        yield* patchedTurnMemory(threadId, julioMessage("d-5", "Question 5"), [], "Prompt");
        expect(calls).toBe(6);

        // 1 more second reaches 60s from the 4th failure (not 62s); concurrent callers allow 1 probe.
        down = false;
        gate = yield* Deferred.make<void>();
        yield* TestClock.adjust("1 second");
        const probe = yield* patchedTurnMemory(
          threadId,
          julioMessage("d-6", "Question 6"),
          [],
          "Prompt",
        ).pipe(Effect.forkChild);
        const bystander = yield* patchedTurnMemory(
          threadId,
          julioMessage("d-7", "Question 7"),
          [],
          "Prompt",
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(calls).toBe(7);
        yield* Deferred.succeed(gate, undefined);
        const recovered = yield* Fiber.join(probe);
        yield* Fiber.join(bystander);
        expect(recovered).toContain("Recovered fact.");
      }),
  );

  it.effect(
    "rechecks match expiry after slower engines finish and applies inclusive 24h status cutoff",
    () =>
      Effect.gen(function* () {
        const slowGate = yield* Deferred.make<void>();
        const fastEngine: MemoryEngine = {
          name: "hindsight",
          recall: () =>
            Effect.succeed({
              groups: [
                [
                  {
                    engine: "hindsight",
                    memory: "own",
                    text: "Expires during slow recall.",
                    expiresAt: 500,
                  },
                ],
              ],
              unavailable: [],
              down: false,
            }),
        };
        const slowEngine: MemoryEngine = {
          name: "graphiti",
          recall: () =>
            Deferred.await(slowGate).pipe(Effect.as({ groups: [], unavailable: [], down: false })),
        };
        const turnMemory = makeTurnMemory({}, { engines: [fastEngine, slowEngine] });
        const fiber = yield* turnMemory(
          threadId,
          julioMessage("slow-1", "Check deploy status"),
          [],
          "Prompt",
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        yield* Deferred.succeed(slowGate, undefined);
        const prompt = yield* Fiber.join(fiber);
        expect(prompt).not.toContain("Expires during slow recall.");
        expect(
          staleness(
            { text: "Migration is running", said: "2026-12-01T00:00:00Z" },
            Date.parse("2026-12-02T00:00:00Z"),
          ),
        ).toBe("old status");
      }),
  );

  describe("prompt-fitting recall", () => {
    const fact = "Julio prefers silent reminders.";
    const block = (label: string, length: number) => label.padEnd(length, " context");
    const longProject = [
      block("Acorn", 390),
      block("Basil", 368),
      block("Cedar", 368),
      block("Dahlia", 368),
    ];
    const longPersonal = [block("Orange", 380), block("Purple", 380)];
    const shortProject = ["North room", "South gate", "East office"];
    const shortPersonal = ["Walks to lunch", "Reads paper maps"];
    const scenarios = [
      {
        label: "personal copy fits when four project lines fill that section",
        own: [longProject[0]!, longProject[2]!, fact],
        shared: [longProject[1]!, longProject[3]!],
        personal: [...shortPersonal, fact],
        projectExpected: longProject,
        personalExpected: [...shortPersonal, fact],
      },
      {
        label: "project copy fits when two personal lines fill that section",
        own: [...shortProject, fact],
        shared: [],
        personal: [...longPersonal, fact],
        projectExpected: [...shortProject, fact],
        personalExpected: longPersonal,
      },
      {
        label: "first ranked project copy keeps its place when both fit",
        own: [fact, ...shortProject],
        shared: [],
        personal: [fact, ...shortPersonal],
        projectExpected: [fact, ...shortProject],
        personalExpected: shortPersonal,
      },
      {
        label: "first ranked personal copy keeps its place when both fit",
        own: [...shortProject, fact],
        shared: [],
        personal: [fact, ...shortPersonal],
        projectExpected: shortProject,
        personalExpected: [fact, ...shortPersonal],
      },
    ];
    const asQuoted = (text: string) =>
      JSON.stringify(text.length <= 380 ? text : `${text.slice(0, 379)}…`);

    it.effect.each(scenarios)("$label", (scenario) =>
      Effect.gen(function* () {
        const inputs: Array<{ engine: string; query: string; timeoutMs: number }> = [];
        const project: MemoryEngine = {
          name: "hindsight",
          recall: (_scope, query, budget) => {
            inputs.push({ engine: "hindsight", query, timeoutMs: budget.timeoutMs });
            return Effect.succeed({
              groups: [
                scenario.own.map((text) => ({ engine: "hindsight", memory: "own", text })),
                scenario.shared.map((text) => ({ engine: "hindsight", memory: "shared", text })),
              ],
              unavailable: [],
              down: false,
            });
          },
        };
        const personal: MemoryEngine = {
          name: "honcho",
          julioTurnsOnly: true,
          recall: (_scope, query, budget) => {
            inputs.push({ engine: "honcho", query, timeoutMs: budget.timeoutMs });
            return Effect.succeed({
              groups: [
                scenario.personal.map((text) => ({ engine: "honcho", memory: "shared", text })),
              ],
              unavailable: [],
              down: false,
            });
          },
        };
        const turnMemory = makeTurnMemory({}, { engines: [project, personal] });
        const query = "How should the reminders be scheduled?";
        const turnPrompt = "Original prompt.";
        const result = yield* turnMemory(
          threadId,
          julioMessage("fit-owner", query),
          [],
          turnPrompt,
        );
        const lines = result.split("\n");
        const about = lines.indexOf("About Julio:");
        const hint = lines.indexOf(
          "These lines may be partial: search your memory for what they leave out.",
        );
        expect(about).toBeGreaterThan(2);
        expect(hint).toBeGreaterThan(about);
        expect(lines.slice(3, about)).toEqual(scenario.projectExpected.map(asQuoted));
        expect(lines.slice(about + 1, hint)).toEqual(scenario.personalExpected.map(asQuoted));
        expect(lines.filter((line) => line === asQuoted(fact))).toHaveLength(1);
        expect(lines[0]).toBe(turnPrompt);
        expect(
          result.slice(turnPrompt.length, result.indexOf("About Julio:")).length +
            "[End of bot memory]".length,
        ).toBeLessThanOrEqual(1_600);
        expect(lines.slice(about, hint).join("\n").length + 1).toBeLessThanOrEqual(800);
        expect(inputs).toEqual([
          { engine: "hindsight", query, timeoutMs: 3_000 },
          { engine: "honcho", query, timeoutMs: 1_500 },
        ]);

        const personalOnly = scenario.personal.filter(
          (text) => ![...scenario.own, ...scenario.shared].includes(text),
        );
        expect(personalOnly.length).toBeGreaterThan(0);
        for (const message of [
          wakeMessage("fit-wake", query),
          interThreadMessage("fit-peer", query),
        ]) {
          const outsider = yield* turnMemory(threadId, message, [], turnPrompt);
          expect(outsider).not.toContain("About Julio:");
          for (const text of personalOnly) expect(outsider).not.toContain(asQuoted(text));
        }
        expect(inputs.map(({ engine }) => engine)).toEqual([
          "hindsight",
          "honcho",
          "hindsight",
          "hindsight",
        ]);
      }),
    );
  });

  it.effect(
    "caches only wake turns until the earliest fact/status deadline, never inter-thread messages",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const factExpiry = 2 * 60_000;
        const engine: MemoryEngine = {
          name: "hindsight",
          recall: () => {
            calls += 1;
            return Effect.succeed({
              groups: [
                calls === 1
                  ? [
                      {
                        engine: "hindsight",
                        memory: "own",
                        text: "Temporary freeze.",
                        expiresAt: factExpiry,
                      },
                    ]
                  : [{ engine: "hindsight", memory: "own", text: `Fact #${calls}` }],
              ],
              unavailable: [],
              down: false,
            });
          },
        };
        const turnMemory = makeTurnMemory({}, { engines: [engine] });
        const wakeText = "Worker finished build for acme/app";

        const first = yield* turnMemory(threadId, wakeMessage("w-1", wakeText), [], "Prompt");
        const second = yield* turnMemory(threadId, wakeMessage("w-2", wakeText), [], "Prompt");
        expect(calls).toBe(1);
        expect(first).toBe(second);

        // Ordinary inter-thread messages without a wake notification never reuse the cache.
        yield* turnMemory(threadId, interThreadMessage("im-1", wakeText), [], "Prompt");
        yield* turnMemory(threadId, interThreadMessage("im-2", wakeText), [], "Prompt");
        expect(calls).toBe(3);

        // Cache entry expires at the fact's own expiry (2m), well before the 10m TTL.
        yield* TestClock.adjust("2 minutes");
        const afterExpiry = yield* turnMemory(threadId, wakeMessage("w-3", wakeText), [], "Prompt");
        expect(calls).toBe(4);
        expect(afterExpiry).toContain("Fact #4");

        // Unrelated Bot's own save does not invalidate; this Bot's own save and shared saves do.
        invalidateTurnRecallCache(otherThreadId, "own");
        yield* turnMemory(threadId, wakeMessage("w-4", wakeText), [], "Prompt");
        expect(calls).toBe(4);

        invalidateTurnRecallCache(threadId, "own");
        yield* turnMemory(threadId, wakeMessage("w-5", wakeText), [], "Prompt");
        expect(calls).toBe(5);

        invalidateTurnRecallCache(otherThreadId, "shared");
        yield* turnMemory(threadId, wakeMessage("w-6", wakeText), [], "Prompt");
        expect(calls).toBe(6);

        // Cache expires after 10 minutes.
        yield* TestClock.adjust("10 minutes");
        yield* turnMemory(threadId, wakeMessage("w-7", wakeText), [], "Prompt");
        expect(calls).toBe(7);
      }),
  );

  it.effect(
    "keeps separate undoable save expiries isolated and handles atomic SQLite rollback",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* attachExpiryStore(sql);

        const may1 = isoDayEndMs("2026-05-01")!;
        const may10 = isoDayEndMs("2026-05-10")!;
        yield* recordMemoryExpiry({
          bot: threadId,
          memory: "own",
          text: "Freeze billing deploys (until 2026-05-01)",
          expiresAtMs: may1,
          documentId: "nuko-save-1",
          episodeId: graphitiSaveEpisodeId(threadId, "save-1"),
          saveId: "save-1",
        });
        // Second undoable save with the same wording must keep save-1's expiry intact.
        yield* recordMemoryExpiry({
          bot: threadId,
          memory: "own",
          text: "Freeze billing deploys (until 2026-05-10)",
          expiresAtMs: may10,
          documentId: "nuko-save-2",
          episodeId: graphitiSaveEpisodeId(threadId, "save-2"),
          saveId: "save-2",
        });

        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Paraphrased billing freeze",
            documentId: "nuko-save-1",
          }),
        ).toBe(may1);
        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Paraphrased billing freeze",
            documentId: "nuko-save-2",
          }),
        ).toBe(may10);
        // A different permanent document with the same wording must NOT inherit save-2's expiry.
        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Freeze billing deploys",
            documentId: "nuko-save-permanent",
          }),
        ).toBeUndefined();

        // Graphiti episodes: paraphrased fact supported only by expiring episodes expires;
        // adding a permanent episode marks it permanently supported (overriding inline dates).
        expect(
          expiryForEpisodes({
            memory: "own",
            bot: threadId,
            episodeIds: [graphitiSaveEpisodeId(threadId, "save-1")],
          }),
        ).toEqual({ kind: "expires", expiresAtMs: may1 });
        expect(
          expiryForEpisodes({
            memory: "own",
            bot: threadId,
            episodeIds: [
              graphitiSaveEpisodeId(threadId, "save-1"),
              graphitiSaveEpisodeId(threadId, "save-permanent"),
            ],
          }),
        ).toEqual({ kind: "permanent" });

        // Trigger a SQLite error on INSERT to verify the DELETE rolls back and in-memory stays intact.
        yield* sql.unsafe(`
          CREATE TRIGGER fail_expiry_insert BEFORE INSERT ON nuko_memory_expiries
          WHEN NEW.text = 'trigger-fail'
          BEGIN
            SELECT RAISE(ABORT, 'disk full');
          END;
        `);
        const failed = yield* recordMemoryExpiry({
          bot: threadId,
          memory: "own",
          text: "trigger-fail",
          expiresAtMs: may10,
          documentId: "nuko-save-1",
          saveId: "save-1",
        }).pipe(Effect.exit);
        expect(Exit.isFailure(failed)).toBe(true);
        // Both in-memory and reloaded SQLite still hold save-1's original may1 expiry.
        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Paraphrased",
            documentId: "nuko-save-1",
          }),
        ).toBe(may1);
        yield* attachExpiryStore(sql);
        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Paraphrased",
            documentId: "nuko-save-1",
          }),
        ).toBe(may1);

        // Repeat automatic save reuses Hindsight document_id while creating a new Graphiti episode:
        // the older episode must keep its own expiry even after the document_id is replaced.
        yield* recordMemoryExpiry({
          bot: threadId,
          memory: "own",
          text: "Auto freeze (until 2026-05-01)",
          expiresAtMs: may1,
          documentId: "auto-doc-1",
          episodeId: "saved-bot-exp-1",
        });
        yield* recordMemoryExpiry({
          bot: threadId,
          memory: "own",
          text: "Auto freeze (until 2026-05-10)",
          expiresAtMs: may10,
          documentId: "auto-doc-1",
          episodeId: "saved-bot-exp-2",
        });
        expect(
          expiryForEpisodes({
            memory: "own",
            bot: threadId,
            episodeIds: ["saved-bot-exp-1"],
          }),
        ).toEqual({ kind: "expires", expiresAtMs: may1 });
        expect(
          expiryForEpisodes({
            memory: "own",
            bot: threadId,
            episodeIds: ["saved-bot-exp-2"],
          }),
        ).toEqual({ kind: "expires", expiresAtMs: may10 });
        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Auto freeze",
            documentId: "auto-doc-1",
          }),
        ).toBe(may10);

        yield* removeMemoryExpiryBySaveId("save-1");
        expect(
          expiryForRecalledMemory({
            memory: "own",
            bot: threadId,
            text: "Paraphrased",
            documentId: "nuko-save-1",
          }),
        ).toBeUndefined();
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );

  it.live("preserves local expiry when forget fails so a surviving engine copy still expires", () =>
    Effect.gen(function* () {
      const mock = yield* withMockServer((req) => {
        if (req.url.endsWith("/memories")) {
          return {
            body: { success: true, bank_id: "bank-own", items_count: 1, async: false },
          };
        }
        // Forget recall fails (engine down).
        return { status: 500, body: { error: "down" } };
      });
      const memory = BotMemory.make(
        {
          hindsight: {
            url: mock.url,
            key: Redacted.make("test-key"),
            bots: new Map([[threadId, { own: "bank-own" }]]),
            reservedBanks: new Set(["bank-own"]),
            validBanks: true,
          },
        },
        () => Effect.succeed({ enabled: true, muteChildren: false }),
      );
      yield* memory.remember(
        threadId,
        "Temporary outage hold (until 2027-02-01)",
        "save-keep",
        "2027-02-01",
      );
      const receipt = yield* memory.forget(threadId, "Temporary outage hold", "no longer needed");
      expect(receipt.forgotten).toEqual([]);
      expect(receipt.unavailable.length).toBeGreaterThan(0);
      // Expiry must still be intact because the engine failed to retire the fact.
      expect(
        expiryForRecalledMemory({
          memory: "own",
          bot: threadId,
          text: "Temporary outage hold",
          documentId: "nuko-save-save-keep",
        }),
      ).toBe(isoDayEndMs("2027-02-01"));
    }).pipe(Effect.scoped),
  );

  it.live(
    "resolves Hindsight observation expiries from source_facts and filters expired standby recall",
    () =>
      Effect.gen(function* () {
        const mock = yield* withMockServer(() => ({
          body: {
            results: [
              {
                id: "obs-1",
                text: "Deploys are frozen temporarily.",
                type: "observation",
                document_id: null,
                mentioned_at: "2020-01-01T00:00:00Z",
                source_fact_ids: ["src-1"],
              },
              {
                id: "fact-2",
                text: "Primary region is us-east-1.",
                type: "world",
                document_id: "doc-perm",
                mentioned_at: "2020-01-01T00:00:00Z",
              },
            ],
            source_facts: {
              "src-1": {
                id: "src-1",
                text: "Freeze deploys",
                document_id: "nuko-save-obs",
                metadata: { nuko_until: "2020-01-02" },
              },
            },
          },
        }));
        const config = {
          url: mock.url,
          key: Redacted.make("test-key"),
          bots: new Map([[threadId, { own: "bank-own" }]]),
          reservedBanks: new Set(["bank-own"]),
          validBanks: true,
        };
        const engine = hindsightEngine(config);
        const recalled = yield* engine.recall(
          { caller: threadId, own: [threadId], shared: false, archives: false },
          "deploy freeze",
          { timeoutMs: 2_000, concurrency: 1, maxTokens: 200, limit: 5 },
        );
        expect((mock.requests[0]?.body as Record<string, unknown>)?.include).toEqual({
          source_facts: { max_tokens: 4_096 },
        });
        expect(recalled.groups[0]?.find((m) => m.text.includes("frozen"))?.stale).toBe("ended");
        expect(
          recalled.groups[0]?.find((m) => m.text.includes("us-east-1"))?.stale,
        ).toBeUndefined();

        // Standby recallBanks also drops expired facts and observations.
        const standby = yield* recallBanks(config, ["bank-own"], "deploy freeze", 200, 2_000, {
          bot: threadId,
        });
        expect(standby.matches.map((m) => m.text)).toEqual(["Primary region is us-east-1."]);
      }).pipe(Effect.scoped),
  );

  it.live(
    "falls back to raw facts when source_facts are truncated and trusts permanent provenance over wording",
    () =>
      Effect.gen(function* () {
        yield* recordMemoryExpiry({
          bot: threadId,
          memory: "own",
          text: "Primary region is us-east-1.",
          expiresAtMs: isoDayEndMs("2020-01-01")!,
          documentId: "old-temp-doc",
          saveId: "old-temp",
        });
        const mock = yield* withMockServer((req) => {
          const body = req.body as { prefer_observations?: boolean; query?: string };
          if (body.query === "truncated-case" && body.prefer_observations === true) {
            return {
              body: {
                results: [
                  {
                    id: "obs-trunc",
                    text: "Deploys are frozen.",
                    type: "observation",
                    document_id: null,
                    mentioned_at: "2020-01-01T00:00:00Z",
                    source_fact_ids: ["missing-src"],
                  },
                ],
                source_facts: {},
                source_facts_truncated: true,
              },
            };
          }
          if (body.query === "truncated-case") {
            return {
              body: {
                results: [
                  {
                    id: "raw-1",
                    text: "Freeze deploys",
                    type: "world",
                    document_id: "doc-exp",
                    mentioned_at: "2020-01-01T00:00:00Z",
                    metadata: { nuko_until: "2020-01-02" },
                  },
                ],
              },
            };
          }
          return {
            body: {
              results: [
                {
                  id: "obs-perm",
                  text: "Primary region is us-east-1 (until 2020-01-01)",
                  type: "observation",
                  document_id: null,
                  mentioned_at: "2026-12-01T00:00:00Z",
                  source_fact_ids: ["perm-src"],
                },
              ],
              source_facts: {
                "perm-src": {
                  id: "perm-src",
                  text: "Primary region is us-east-1.",
                  document_id: "permanent-doc",
                },
              },
            },
          };
        });
        const config = {
          url: mock.url,
          key: Redacted.make("test-key"),
          bots: new Map([[threadId, { own: "bank-own" }]]),
          reservedBanks: new Set(["bank-own"]),
          validBanks: true,
        };
        const engine = hindsightEngine(config);

        const truncated = yield* engine.recall(
          { caller: threadId, own: [threadId], shared: false, archives: false },
          "truncated-case",
          { timeoutMs: 2_000, concurrency: 1, maxTokens: 200, limit: 5 },
        );
        expect(truncated.groups[0]?.[0]?.stale).toBe("ended");
        const retryBody = mock.requests[1]?.body as {
          types?: string[];
          prefer_observations?: boolean;
        };
        expect(retryBody.types).toEqual(["world", "experience"]);
        expect(retryBody.prefer_observations).toBe(false);

        // Observations with missing/empty source_fact_ids also fall back to raw facts.
        const missingIdsMock = yield* withMockServer((req) => {
          const body = req.body as { prefer_observations?: boolean };
          if (body.prefer_observations === true) {
            return {
              body: {
                results: [
                  {
                    id: "obs-no-ids",
                    text: "Deploys are frozen.",
                    type: "observation",
                    document_id: null,
                    mentioned_at: "2020-01-01T00:00:00Z",
                  },
                ],
              },
            };
          }
          return {
            body: {
              results: [
                {
                  id: "raw-2",
                  text: "Freeze deploys",
                  type: "world",
                  document_id: "doc-exp-2",
                  mentioned_at: "2020-01-01T00:00:00Z",
                  metadata: { nuko_until: "2020-01-02" },
                },
              ],
            },
          };
        });
        const missingIdsEngine = hindsightEngine({
          url: missingIdsMock.url,
          key: Redacted.make("test-key"),
          bots: new Map([[threadId, { own: "bank-own" }]]),
          reservedBanks: new Set(["bank-own"]),
          validBanks: true,
        });
        const retried = yield* missingIdsEngine.recall(
          { caller: threadId, own: [threadId], shared: false, archives: false },
          "freeze",
          { timeoutMs: 2_000, concurrency: 1, maxTokens: 200, limit: 5 },
        );
        expect(retried.groups[0]?.[0]?.stale).toBe("ended");
        expect(missingIdsMock.requests).toHaveLength(2);

        // Resolved permanent provenance keeps observation current despite an older temporary save.
        const perm = yield* engine.recall(
          { caller: threadId, own: [threadId], shared: false, archives: false },
          "region",
          { timeoutMs: 2_000, concurrency: 1, maxTokens: 200, limit: 5 },
        );
        expect(perm.groups[0]?.[0]?.stale).toBeUndefined();
      }).pipe(Effect.scoped),
  );

  it.live("aborts save before publishing to Graphiti when expiry persistence fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* attachExpiryStore(sql);
      yield* sql.unsafe(`
        CREATE TRIGGER fail_before_publish BEFORE INSERT ON nuko_memory_expiries
        BEGIN
          SELECT RAISE(ABORT, 'disk full');
        END;
      `);
      const mock = yield* withMockServer(() => ({ body: { added: true } }));
      const memory = BotMemory.make(
        { graphiti: { url: mock.url, key: Redacted.make("test-key") } },
        () => Effect.succeed({ enabled: true, muteChildren: false }),
        { background: (effect) => effect },
      );
      const result = yield* memory
        .remember(threadId, "Freeze deploys (until 2027-03-01)", "save-fail", "2027-03-01")
        .pipe(Effect.exit);
      expect(Exit.isFailure(result)).toBe(true);
      expect(mock.requests).toEqual([]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory), Effect.scoped),
  );

  it.live(
    "preserves Graphiti expiry suffix on max-length pre-formatted saves and uses earliest deadline",
    () =>
      Effect.gen(function* () {
        const mock = yield* withMockServer((req) => {
          if (req.url.endsWith("/v1/episodes")) return { body: { added: true } };
          return {
            body: {
              facts: [
                {
                  uuid: "edge-1",
                  fact: "Freeze is active (until 2027-01-05)",
                  valid_at: null,
                  invalid_at: "2028-01-01T00:00:00Z",
                  created_at: "2026-12-01T00:00:00Z",
                },
                {
                  uuid: "edge-2",
                  fact: "Database migration is running",
                  valid_at: null,
                  invalid_at: null,
                  created_at: "2026-12-01T00:00:00Z",
                },
              ],
            },
          };
        });
        const engine = graphitiEngine({ url: mock.url, key: Redacted.make("test-key") });
        const longText = formatWithUntil("a".repeat(12_000), "2027-01-05")!;
        yield* engine.save!(threadId, "own", longText, "Chief", "save-long", "2027-01-05");
        const sentBody = (mock.requests[0]?.body as { body?: string } | undefined)?.body ?? "";
        expect(sentBody.length).toBeLessThanOrEqual(12_000);
        expect(sentBody.endsWith(" (until 2027-01-05)")).toBe(true);

        const recalled = yield* engine.recall(
          { caller: threadId, own: [threadId], shared: false, archives: false },
          "freeze",
          { timeoutMs: 2_000, concurrency: 1, maxTokens: 200, limit: 5 },
        );
        const freezeMatch = recalled.groups[0]?.find((m) => m.text.includes("Freeze"));
        expect(freezeMatch?.expiresAt).toBe(isoDayEndMs("2027-01-05"));
        // WIP status line deadline is 24h after created_at, not unbounded.
        expect(
          stalenessDeadlineMs({
            text: "Database migration is running",
            said: "2026-12-01T00:00:00Z",
          }),
        ).toBe(Date.parse("2026-12-02T00:00:00Z"));
        // Extended authoritative metadata overrides an older trailing date in text.
        expect(
          stalenessDeadlineMs({
            text: "Freeze deploys (until 2026-05-01)",
            expiresAtMs: isoDayEndMs("2027-06-01")!,
          }),
        ).toBe(isoDayEndMs("2027-06-01"));
        // Explicit permanent support (`expiresAtMs: null`) overrides a retained inline `(until ...)`.
        expect(
          staleness(
            { text: "Freeze deploys (until 2020-01-01)", expiresAtMs: null },
            Date.parse("2026-12-02T00:00:00Z"),
          ),
        ).toBeUndefined();
        // Standby reply prompt filters notes expired by `nowMs`.
        const standbyPrompt = standbyReplyPrompt(
          {
            name: "Chief",
            preferences: "",
            summary: "",
            notes: [
              { title: "Expired note", body: "Old body", until: "2026-12-01" },
              { title: "Active note", body: "Current body", until: "2026-12-10" },
            ],
            workers: [],
          },
          [],
          "status?",
          [],
          false,
          Date.parse("2026-12-05T00:00:00Z"),
        );
        expect(standbyPrompt).not.toContain("Expired note");
        expect(standbyPrompt).toContain("Active note");
      }).pipe(Effect.scoped),
  );

  it("detects and masks base64-encoded credentials including after = and in URL query params", () => {
    const encodedStripe = Buffer.from("sk_live_1234567890abcdef", "utf8").toString("base64");
    const encodedKey = Buffer.from("-----BEGIN OPENSSH PRIVATE KEY-----", "utf8").toString(
      "base64",
    );
    expect(holdsSecretValue(encodedStripe)).toBe(true);
    expect(holdsSecret(encodedStripe)).toBe(true);
    expect(maskSecretsIn(`value ${encodedStripe}`).text).toBe("value [secret withheld]");
    expect(holdsSecretValue(`payload=${encodedStripe}`)).toBe(true);
    expect(maskSecretsIn(`payload=${encodedStripe}`).text).toBe("payload=[secret withheld]");
    expect(holdsSecretValue(`https://example.com/hook?v=${encodedStripe}&ok=1`)).toBe(true);
    expect(maskSecretsIn(`https://example.com/hook?v=${encodedStripe}&ok=1`).text).toBe(
      "https://example.com/hook?v=[secret withheld]&ok=1",
    );
    // Standard base64 with +, /, = percent-encoded by URL serialization is also caught and masked.
    const rawWithPlusSlash = Buffer.from("sk_live_1234567890ab?>?~~~", "utf8").toString("base64");
    const urlEncoded = encodeURIComponent(rawWithPlusSlash);
    expect(urlEncoded).toContain("%2B");
    expect(urlEncoded).toContain("%2F");
    expect(urlEncoded).toContain("%3D");
    expect(holdsSecretValue(`https://example.com/hook?k=${urlEncoded}&ok=1`)).toBe(true);
    expect(maskSecretsIn(`https://example.com/hook?k=${urlEncoded}&ok=1`).text).toBe(
      "https://example.com/hook?k=[secret withheld]&ok=1",
    );
    expect(holdsSecretValue(encodedKey)).toBe(true);
    expect(maskSecretsIn(`value ${encodedKey}`).text).toBe("value [secret withheld]");
    // Line-wrapped Base64 PEM private key is masked in full, leaving trailing prose intact.
    const pemKey = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "QyNTUxOQAAACBfakekeymaterialfakekeymaterialfakekeymaterial1234567890ab",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const wrappedKey = Buffer.from(pemKey, "utf8").toString("base64").replace(/.{64}/gu, "$&  \n");
    const maskedWrapped = maskSecretsIn(`key:\n${wrappedKey}\n\nafterwards`).text;
    expect(maskedWrapped).toBe("key:\n[secret withheld]\n\nafterwards");
    // Single-line Base64 PEM longer than 4,096 chars is also detected and masked in full.
    const bigPem = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(3_600)}\n-----END PRIVATE KEY-----`;
    const bigBase64 = Buffer.from(bigPem, "utf8").toString("base64");
    expect(bigBase64.length).toBeGreaterThan(4_096);
    expect(holdsSecretValue(bigBase64)).toBe(true);
    expect(maskSecretsIn(`pem ${bigBase64}`).text).toBe("pem [secret withheld]");
    // Ordinary base64 prose is not flagged.
    const benign = Buffer.from("hello world from nuko tests", "utf8").toString("base64");
    expect(holdsSecretValue(benign)).toBe(false);
  });
});
