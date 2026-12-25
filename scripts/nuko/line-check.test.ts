// oxlint-disable effecttsgo/global-date -- It writes the times of a made-up log.
import * as NodeSqlite from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";

import { checkLine } from "./line-check.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3600;
const iso = (second: number) => new Date(START + second * 1000).toISOString();
type Payload = Record<string, unknown>;
type Entry = readonly [
  second: number,
  type: string,
  payload: Payload,
  command?: string | undefined,
];

const writes = (second: number, id: string, by: "user" | "agent" = "user"): Entry => [
  second,
  "message.updated",
  {
    id,
    role: "user",
    createdBy: by,
    creationSource: by === "user" ? "web" : "server",
    createdAt: iso(second),
  },
];
const run = (
  second: number,
  number: number,
  message: string,
  status: string,
  more: Payload = {},
  command?: string,
): Entry => [
  second,
  "run.updated",
  {
    id: `run:${number}`,
    status,
    userMessageId: message,
    providerInstanceId: "codex",
    modelSelection: { model: "one" },
    activeAttemptId: status === "queued" ? null : `attempt:${number}`,
    ordinal: number,
    nukoInLine: true,
    nukoWaitsFor: "turn",
    ...more,
  },
  command,
];
const item = (
  second: number,
  number: number,
  message: string,
  status: string,
  intent = "turn_start",
): Entry => [
  second,
  "turn-item.updated",
  { type: "user_message", messageId: message, runId: `run:${number}`, status, inputIntent: intent },
];
const opens = (second: number, number: number, status = "running", more: Payload = {}): Entry => [
  second,
  "provider-turn.updated",
  { id: `turn:${number}`, runAttemptId: `attempt:${number}`, status, ...more },
];
const reads = (second: number, number: number, message: string) => [
  run(second, number, message, "running"),
  item(second, number, message, "completed"),
  opens(second, number),
];

const check = (
  log: ReadonlyArray<Entry>,
  commands: Record<string, string> = {},
  end = HOUR,
  explain: ReadonlyArray<string> = [],
  archivedAt: string | null = null,
) => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, aggregate_kind TEXT, stream_id TEXT,
      event_type TEXT, occurred_at TEXT, command_id TEXT, payload_json TEXT, application_event_version INTEGER);
    CREATE TABLE orchestration_command_receipts (command_id TEXT, aggregate_kind TEXT, status TEXT, command_type TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_metadata (projection_name TEXT, last_sequence INTEGER, updated_at TEXT);
  `);
  db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES ('bot', ?, NULL, ?)").run(
    archivedAt,
    '{"botConfig":{"enabled":true}}',
  );
  const insert = db.prepare(
    "INSERT INTO orchestration_events VALUES (NULL, 'thread', 'bot', ?, ?, ?, ?, 2)",
  );
  for (const [second, type, payload, command] of log)
    insert.run(type, iso(second), command ?? null, JSON.stringify(payload));
  for (const [id, type] of Object.entries(commands))
    db.prepare(
      "INSERT INTO orchestration_command_receipts VALUES (?, 'thread', 'accepted', ?)",
    ).run(id, type);
  const report = checkLine(db, { hours: 24, until: START + end * 1000, explain });
  db.close();
  return report;
};
const found = (...input: Parameters<typeof check>) =>
  check(...input).unexplained.map(({ what }) => what);

const agentsTurnRuns = [writes(0, "agents", "agent"), ...reads(1, 1, "agents")];
const agentsTurnEnds = run(60, 1, "agents", "completed");
const twoWait = [
  writes(10, "owners"),
  run(10, 2, "owners", "queued"),
  writes(20, "later", "agent"),
  run(20, 3, "later", "queued"),
];

describe("the check of a Bot's line from its log", () => {
  it("finds nothing when the owner's message goes first and is read", () => {
    const report = check([
      ...agentsTurnRuns,
      ...twoWait,
      agentsTurnEnds,
      ...reads(61, 2, "owners"),
      run(90, 2, "owners", "completed"),
      ...reads(91, 3, "later"),
    ]);
    expect(report.unexplained).toEqual([]);
    expect(report.becameOfThem).toEqual({ read: 1 });
  });

  it("finds a later message that starts a turn before the owner's", () => {
    const log = [
      ...agentsTurnRuns,
      ...twoWait,
      agentsTurnEnds,
      ...reads(61, 3, "later"),
      run(90, 3, "later", "completed"),
      ...reads(91, 2, "owners"),
    ];
    expect(found(log)).toEqual(["another message went before one of the owner's"]);
  });

  it("finds an agent's earlier message that starts a turn before the owner's", () => {
    const log = [
      ...agentsTurnRuns,
      writes(5, "earlier", "agent"),
      run(5, 3, "earlier", "queued"),
      writes(10, "owners"),
      run(10, 2, "owners", "queued"),
      agentsTurnEnds,
      ...reads(61, 3, "earlier"),
      run(90, 3, "earlier", "completed"),
      ...reads(91, 2, "owners"),
    ];
    expect(check(log).unexplained).toMatchObject([{ facts: { "it came": "earlier" } }]);
  });

  it("finds a later message that joins a turn before the owner's", () => {
    const log = [
      ...agentsTurnRuns,
      ...twoWait,
      item(30, 1, "later", "pending", "promoted_queued_to_steer"),
      agentsTurnEnds,
      ...reads(61, 2, "owners"),
    ];
    expect(found(log)).toEqual(["another message went before one of the owner's"]);
  });

  it("accepts a later one that the owner sent now, and not one the core let in", () => {
    const joins = (command: string) => [
      ...agentsTurnRuns,
      ...twoWait,
      [
        30,
        "turn-item.updated",
        {
          type: "user_message",
          messageId: "later",
          runId: "run:1",
          status: "pending",
          inputIntent: "promoted_queued_to_steer",
        },
        command,
      ] as const,
      agentsTurnEnds,
      ...reads(61, 2, "owners"),
    ];
    const promote = "queued-message.promote-to-steer";
    expect(check(joins("tap"), { tap: promote })).toMatchObject({
      unexplained: [],
      wentBefore: { "somebody sent the other one now": 1 },
    });
    expect(found(joins("command:core-join:3"), { "command:core-join:3": promote })).toHaveLength(1);
  });

  it("accepts a later one that somebody started from the line", () => {
    const log = [
      ...agentsTurnRuns,
      ...twoWait,
      agentsTurnEnds,
      run(60, 3, "later", "queued", { queuePosition: 1 }, "start"),
      run(60, 2, "owners", "queued", { queuePosition: 2 }, "start"),
      run(61, 3, "later", "running", {}, "command:system:start-queued:run:3"),
      item(61, 3, "later", "completed"),
      opens(61, 3),
      run(90, 3, "later", "completed"),
      ...reads(91, 2, "owners"),
    ];
    expect(check(log, { start: "queued-run.start" })).toMatchObject({
      unexplained: [],
      wentBefore: { "somebody moved the other one ahead": 1 },
    });
  });

  it("lets only the owner's own later message join past one queued for a turn of its own", () => {
    const joinsPast = (by: "user" | "agent", queued: Payload, owners = "owners") =>
      check([
        ...agentsTurnRuns,
        writes(10, owners),
        run(10, 2, owners, "queued", queued),
        writes(20, "later", by),
        item(30, 1, "later", "completed", "steer"),
        agentsTurnEnds,
        ...reads(61, 2, owners),
      ]);
    for (const queued of [
      { explicitQueue: true, nukoWaitsFor: undefined },
      { nukoWaitsFor: undefined },
      { nukoOwnTurnFrom: iso(0) },
    ]) {
      expect(joinsPast("user", queued).unexplained).toEqual([]);
      expect(joinsPast("agent", queued).unexplained).toHaveLength(1);
    }
    expect(joinsPast("user", {}).unexplained).toHaveLength(1);
    const cardJoinsPast = (queued: Payload) =>
      found([
        ...agentsTurnRuns,
        writes(10, "owners"),
        run(10, 2, "owners", "queued", queued),
        writes(20, "nuko-chief-question:1", "agent"),
        item(30, 1, "nuko-chief-question:1", "completed", "steer"),
        agentsTurnEnds,
        ...reads(61, 2, "owners"),
      ]);
    expect(cardJoinsPast({ nukoWaitsFor: undefined })).toEqual([]);
    expect(cardJoinsPast({ nukoOwnTurnFrom: iso(0) })).toHaveLength(1);
    expect(
      joinsPast("user", { nukoWaitsFor: undefined }, "nuko-question-answer:1").unexplained,
    ).toHaveLength(1);
  });

  it("knows whether the Bot was archived at the end of the hours, not today", () => {
    const waits = [
      ...agentsTurnRuns,
      writes(10, "owners"),
      run(10, 2, "owners", "queued"),
      agentsTurnEnds,
    ];
    expect(check(waits, {}, HOUR, [], iso(2 * HOUR)).unexplained).toHaveLength(1);
    expect(check(waits, {}, HOUR, [], iso(120)).unexplained).toEqual([]);
    const life = (second: number, type: string): Entry => [second, `thread.${type}`, {}];
    const [first, ...rest] = [life(120, "archived"), life(3500, "unarchived")] as const;
    expect(found([...waits, first, ...rest])).toEqual([]);
    expect(found([...waits, first, life(300, "unarchived")])).toHaveLength(1);
  });

  it("finds one that was read in two turns", () => {
    const log = [
      writes(0, "owners"),
      ...reads(1, 1, "owners"),
      run(30, 1, "owners", "completed"),
      ...reads(31, 2, "owners"),
      run(60, 2, "owners", "completed"),
    ];
    expect(found(log)).toEqual(["one of the owner's was read in more than one turn"]);
  });

  it("counts a read only when the turn began, however that turn ended", () => {
    const twice = (first: string, status: string) =>
      found([
        writes(0, "owners"),
        run(1, 1, "owners", "running"),
        item(1, 1, "owners", "completed"),
        opens(1, 1, first),
        run(30, 1, "owners", status),
        ...reads(31, 2, "owners"),
      ]);
    expect(twice("running", "interrupted")).toHaveLength(1);
    expect(twice("running", "failed")).toHaveLength(1);
    expect(twice("pending", "failed")).toEqual([]);
    const droppedLater = [
      writes(0, "owners"),
      ...reads(1, 1, "owners"),
      opens(20, 1, "interrupted", { promptDropped: true }),
      run(30, 1, "owners", "interrupted"),
      ...reads(31, 2, "owners"),
    ];
    expect(found(droppedLater)).toEqual([]);
    const aLaterTurnDropped = [
      writes(0, "owners"),
      ...reads(1, 1, "owners"),
      opens(20, 1, "interrupted", { id: "turn:goal", promptDropped: true }),
      run(30, 1, "owners", "completed"),
    ];
    expect(check(aLaterTurnDropped)).toMatchObject({ unexplained: [], becameOfThem: { read: 1 } });
  });

  it("accepts a later one that somebody moved ahead", () => {
    const moves = { queuePosition: 1 };
    const log = [
      ...agentsTurnRuns,
      ...twoWait,
      run(30, 3, "later", "queued", moves, "move"),
      run(30, 2, "owners", "queued", { queuePosition: 2 }, "move"),
      agentsTurnEnds,
      ...reads(61, 3, "later"),
      run(90, 3, "later", "completed"),
      ...reads(91, 2, "owners"),
    ];
    expect(check(log, { move: "queued-run.reorder" })).toMatchObject({
      unexplained: [],
      wentBefore: { "somebody moved the other one ahead": 1 },
    });
    const movedBack = [
      ...log.slice(0, -8),
      run(40, 2, "owners", "queued", { queuePosition: 1 }, "back"),
      run(40, 3, "later", "queued", { queuePosition: 2 }, "back"),
      ...log.slice(-8),
    ];
    const reorder = "queued-run.reorder";
    expect(found(movedBack, { move: reorder, back: reorder })).toHaveLength(1);
  });

  it("finds a long wait beside a free Bot also when another turn ends it, not one behind a turn", () => {
    const waitsFor = (freeAt: number) => [
      ...agentsTurnRuns,
      writes(10, "owners"),
      run(10, 2, "owners", "queued"),
      run(freeAt, 1, "agents", "completed"),
      run(1000, 2, "owners", "queued", { queueHeld: true }),
    ];
    expect(found(waitsFor(60))).toEqual(["one of the owner's waited although the Bot was free"]);
    expect(found(waitsFor(990))).toEqual([]);
    expect(check(waitsFor(990).slice(0, -1), {}, 1000).becameOfThem).toEqual({
      "waits: its turn comes next": 1,
    });
  });

  it("counts the hours with the core apart and names whose message waits outside its line", () => {
    const outside = { nukoInLine: false };
    const report = check(
      [
        writes(0, "before", "agent"),
        run(0, 1, "before", "running", outside),
        run(10, 1, "before", "completed", outside),
        writes(20, "owners"),
        run(20, 2, "owners", "queued", { ...outside, queueHeld: true }),
        writes(1800, "with", "agent"),
        ...reads(1800, 3, "with"),
      ],
      {},
      HOUR,
    );
    expect(report).toMatchObject({ coreHours: 0.5, placedByTheCore: 1, notPlacedByTheCore: 0 });
    expect(check([writes(0, "owners"), ...reads(1, 1, "owners")], {}, 60).coreHours).toBe(0);
    expect(check([writes(0, "o"), run(1, 1, "o", "running", outside)]).coreHours).toBeUndefined();
    expect(report.notInTheCoresLine).toMatchObject([
      { by: "typed by the owner", hours: 1, held: true },
    ]);
  });

  it("explains one finding without a text or an id", () => {
    const log = [...agentsTurnRuns, ...twoWait, agentsTurnEnds, ...reads(61, 3, "later")];
    const [finding] = check(log).unexplained;
    const [timeline] = check(log, {}, HOUR, [finding!.reference]).timelines;
    expect(timeline).toMatch(/typed by the owner[\s\S]*IT arrives[\s\S]*the server[\s\S]*running/u);
    expect(timeline).not.toMatch(/owners|later|run:/u);
  });

  it("explains a second read, past a notice that has neither a message nor a turn", () => {
    const log = [
      writes(0, "owners"),
      ...reads(1, 1, "owners"),
      [5, "turn-item.updated", { type: "notification", status: "completed" }] as const,
      run(30, 1, "owners", "interrupted"),
      ...reads(31, 2, "owners"),
    ];
    const [finding] = check(log).unexplained;
    const [timeline] = check(log, {}, HOUR, [finding!.reference]).timelines;
    expect(timeline).toMatch(/IT is completed in turn 1[\s\S]*IT is completed in turn 2/u);
    const beforeIt = [log[0]!, log[4]!, ...log.slice(1, 4), ...log.slice(5)];
    expect(check(beforeIt, {}, HOUR, [finding!.reference]).timelines[0]).toMatch(
      /a notice without a message is completed in no turn/u,
    );
  });

  it("finds one that no turn read and that does not wait", () => {
    expect(found([...agentsTurnRuns, agentsTurnEnds, writes(70, "owners")])).toEqual([
      "one of the owner's was not read and does not wait",
    ]);
    const joinedAndForgotten = [
      ...agentsTurnRuns,
      writes(10, "owners"),
      item(11, 1, "owners", "pending", "steer"),
      agentsTurnEnds,
    ];
    expect(found(joinedAndForgotten)).toEqual([
      "one of the owner's was not read and does not wait",
    ]);
  });

  it("finds one that waits although the Bot is free, and accepts one that a Stop holds", () => {
    const waits = (more: Payload) => [
      ...agentsTurnRuns,
      writes(10, "owners"),
      run(10, 2, "owners", "queued", more),
      agentsTurnEnds,
    ];
    expect(found(waits({}))).toEqual(["one of the owner's waits and nothing holds it"]);
    expect(check(waits({ queueHeld: true }))).toMatchObject({
      unexplained: [],
      becameOfThem: { "waits: held by a Stop or a failed turn": 1 },
    });
  });
});
