import { assert, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import { nukoTurnRunIds } from "./botChat/sharedTurn.ts";
import { nukoRunsOfTurn } from "./openOwnerMessages.ts";

const bot = ThreadId.make("thread:bot");
const id = (ordinal: number) => RunId.make(`run:${ordinal}`);
const run = (ordinal: number, more: Partial<OrchestrationV2Run> = {}) =>
  ({ id: id(ordinal), ordinal, status: "completed", ...more }) as OrchestrationV2Run;

const chatOf = (stored: ReadonlyArray<OrchestrationV2Run>) => {
  const read: Array<number> = [];
  const getThreadRecords = (
    _threadId: ThreadId,
    _fields: ReadonlyArray<string>,
    { latestRunLimit, runIds }: ProjectionRecordFilter = {},
  ) => {
    const runs =
      latestRunLimit !== undefined
        ? stored.slice(-latestRunLimit)
        : stored.filter((candidate) => runIds === undefined || runIds.includes(candidate.id));
    read.push(runs.length);
    return Effect.succeed({ runs });
  };
  return { read, threads: { getThreadRecords } as never };
};

const LONG_AGO = 5;
const NOW = 4_000;
const history = Array.from({ length: NOW }, (_, at) => run(at + 1));

it.effect("finds the start of a turn that background work goes on with after 4,000 others", () =>
  Effect.gen(function* () {
    const last = run(NOW, {
      status: "interrupted",
      backgroundContinuationOfRunId: id(LONG_AGO),
    });
    const { read, threads } = chatOf([...history.slice(0, -1), last]);
    const { runs } = yield* nukoRunsOfTurn(threads, bot, last.id);
    assert.deepEqual(nukoTurnRunIds(runs, last), [last.id, id(LONG_AGO)]);
    assert.deepEqual(read, [100, 1]);
  }),
);

it.effect("reads the latest 100 turns once when nothing goes back further", () =>
  Effect.gen(function* () {
    const { read, threads } = chatOf(history);
    yield* nukoRunsOfTurn(threads, bot, id(NOW));
    assert.deepEqual(read, [100]);
  }),
);

it.effect("reads the whole chat for a turn from before the latest 100", () =>
  Effect.gen(function* () {
    const { threads } = chatOf(history);
    const { runs } = yield* nukoRunsOfTurn(threads, bot, id(LONG_AGO));
    assert.lengthOf(runs, NOW);
  }),
);
