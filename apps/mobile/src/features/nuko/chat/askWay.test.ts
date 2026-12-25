import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { askRequest, askWay } from "./askWay";

type Item = DeskItem<EnvironmentThreadShell>;

const shell = (id: string) =>
  ({ id: ThreadId.make(id), environmentId: EnvironmentId.make("home") }) as EnvironmentThreadShell;
const worker = shell("worker");
const thread = { environmentId: worker.environmentId, threadId: worker.id };
const routineId = ScheduledTaskId.make("routine-1");

type Way = ReturnType<typeof askWay>;
const thereabouts: Way = { kind: "thread", thread };
const settings: Way = { kind: "page" };

const waiting: Record<Item["kind"], readonly [worker: Way, own: Way]> = {
  approval: [thereabouts, { kind: "chat" }],
  question: [thereabouts, { kind: "chat" }],
  action: [thereabouts, { kind: "step" }],
  guest: [thereabouts, { kind: "chat" }],
  message: [thereabouts, { kind: "chat" }],
  routine: [settings, settings],
  tools: [settings, settings],
  proposal: [settings, settings],
  work: [thereabouts, settings],
};

const item = (kind: string, more: Partial<Item> = {}) =>
  ({ key: kind, bot: shell("bot"), worker: null, kind, since: "", ...more }) as Item;

it.each(Object.entries(waiting))("gives a waiting %s a way out", (kind, [workers, own]) => {
  expect(askWay(item(kind, { worker }))).toEqual(workers);
  expect(askWay(item(kind))).toEqual(own);
});

it("answers a routine on its card, and opens work on another computer where it runs", () => {
  const routine = { title: "Every minute", id: routineId };
  expect(askWay(item("routine", { routine }))).toEqual({ kind: "answer" });
  const work = { id: "w", title: "Far away", thread };
  expect(askWay(item("work", { work }))).toEqual(thereabouts);
  expect(askWay(item("approval", { work }))).toEqual(thereabouts);
});

it("answers a worker's approval on its card only when it names the request", () => {
  const requestId = RuntimeRequestId.make("r");
  expect(askWay(item("approval", { worker, requestId }))).toEqual({ kind: "answer" });
});

it("names the request a routine's buttons wait on, so going to it wakes them", () => {
  const routine = { title: "Every minute", id: routineId };
  expect(askRequest(item("routine", { routine: { ...routine, requestId: "r" } }))).toBe("r");
  expect(askRequest(item("routine", { routine }))).toBe(routineId);
});

it("answers a Bot's question card and proposal on their cards", () => {
  expect(askWay(item("question", { questionId: "q" }))).toEqual({ kind: "answer" });
  expect(askWay(item("proposal", { proposalId: "p" }))).toEqual({ kind: "answer" });
});
