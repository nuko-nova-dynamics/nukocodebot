import type { DeskItem } from "@t3tools/client-runtime/nuko/desk";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";

export interface RoutineAsk {
  readonly routineId: ScheduledTaskId;
  readonly title: string;
  readonly requestedAt: string;
  readonly requestId?: string;
}

export function routineAsk(item: Pick<DeskItem<unknown>, "routine" | "since">): RoutineAsk | null {
  const { routine, since } = item;
  if (routine?.id === undefined) return null;
  return {
    routineId: routine.id,
    title: routine.title,
    requestedAt: since,
    ...(routine.requestId === undefined ? {} : { requestId: routine.requestId }),
  };
}

export function heldRoutineAsk(
  shown: RoutineAsk,
  now: RoutineAsk,
): { readonly ask: RoutineAsk; readonly newer: boolean } {
  const same = shown.requestId === now.requestId && shown.requestedAt === now.requestedAt;
  return { ask: shown, newer: !same };
}
