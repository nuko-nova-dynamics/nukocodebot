import {
  type NukoRoutineApproval,
  routineApprovalCardState,
} from "@t3tools/client-runtime/nuko/routines";
import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { heldRoutineAsk, routineAsk } from "./routineAsk";

type Routine = NonNullable<Parameters<typeof routineApprovalCardState>[0]>;

const id = ScheduledTaskId.make("routine-1");
const ask = (requestId: string, requestedAt: string) =>
  routineAsk({ since: requestedAt, routine: { title: "Check the disks", id, requestId } })!;
const waitingFor = (change: Pick<NukoRoutineApproval, "requestId" | "requestedAt">) =>
  ({ task: { id }, approval: null, pendingChange: change }) as unknown as Routine;

const first = { requestId: "first", requestedAt: "2026-12-22T21:00:00.000Z" };
const second = { requestId: "second", requestedAt: "2026-12-22T21:05:00.000Z" };

it("keeps the request it showed when the Bot replaces it while the card is open", () => {
  const shown = ask(first.requestId, first.requestedAt);
  expect(routineApprovalCardState(waitingFor(first), shown).kind).toBe("open");

  const now = ask(second.requestId, second.requestedAt);
  const held = heldRoutineAsk(shown, now);
  expect(held.newer).toBe(true);
  expect(routineApprovalCardState(waitingFor(second), held.ask).kind).toBe("replaced");
});

it("asks about the newer request once it is shown", () => {
  const now = ask(second.requestId, second.requestedAt);
  const held = heldRoutineAsk(now, now);
  expect(held.newer).toBe(false);
  expect(routineApprovalCardState(waitingFor(second), held.ask).kind).toBe("open");
});
