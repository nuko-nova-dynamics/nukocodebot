import type { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

export interface KeptCommand {
  readonly unit: string;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly task: OrchestrationV2PendingBackgroundTask;
  readonly output: string;
  readonly stopping?: true;
}

const commands = new Map<string, KeptCommand>();

export const keptCommands = {
  all: (): ReadonlyArray<KeptCommand> => [...commands.values()],
  running: () => [...commands.values()].filter(({ stopping }) => stopping !== true),
  add: (command: KeptCommand) => void commands.set(command.unit, command),
  remove: (unit: string) => void commands.delete(unit),
  clear: () => commands.clear(),
};

const keptTasks = (providerThreadId: ProviderThreadId) =>
  keptCommands
    .running()
    .flatMap((kept) => (kept.providerThreadId === providerThreadId ? [kept.task] : []));

export const isKeptCommand = (taskId: string) =>
  keptCommands.all().some(({ task }) => task.taskId === taskId);

export const hasKeptCommand = (threadId: ThreadId) =>
  keptCommands.running().some((kept) => kept.threadId === threadId);

const STOPS = new Set(["run.interrupt", "thread.stop"]);
const STOPS_IF_IT_CHANGED_SOMETHING = new Set([
  "thread.background-work.settle",
  "thread.settle",
  "thread.archive",
  "thread.delete",
]);

export const nukoStopKeptCommands = (
  command: { readonly type: string; readonly threadId?: ThreadId; readonly subagent?: unknown },
  result: { readonly replayed?: true; readonly storedEvents: ReadonlyArray<unknown> },
) => {
  const endsItsWork =
    STOPS.has(command.type) ||
    (STOPS_IF_IT_CHANGED_SOMETHING.has(command.type) &&
      command.subagent === undefined &&
      result.storedEvents.length > 0);
  if (!endsItsWork || result.replayed === true) return;
  for (const kept of keptCommands.running())
    if (kept.threadId === command.threadId) keptCommands.add({ ...kept, stopping: true });
};

export const startedKeptCommand = (
  item: Pick<OrchestrationV2TurnItem, "id" | "type" | "nativeItemRef">,
  { task }: Pick<KeptCommand, "task">,
) =>
  item.type === "command_execution" &&
  (item.id === task.itemId ||
    (item.nativeItemRef?.nativeId != null &&
      [task.taskId, task.nativeItemId].includes(item.nativeItemRef.nativeId)));

export const nukoWithKeptCommands = <
  T extends Pick<OrchestrationV2ProviderThread, "id" | "pendingBackgroundTasks">,
>(
  providerThread: T,
): T => {
  const listed = providerThread.pendingBackgroundTasks ?? [];
  const missing = keptTasks(providerThread.id).filter(
    ({ taskId }) => !listed.some((task) => task.taskId === taskId),
  );
  return missing.length === 0
    ? providerThread
    : { ...providerThread, pendingBackgroundTasks: [...listed, ...missing] };
};

export const nukoWithoutKeptCommands = <
  T extends {
    readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
>(
  projection: T,
): T =>
  keptCommands.all().length === 0
    ? projection
    : {
        ...projection,
        providerThreads: projection.providerThreads.map((row) => ({
          ...row,
          pendingBackgroundTasks: (row.pendingBackgroundTasks ?? []).filter(
            ({ taskId }) => !isKeptCommand(taskId),
          ),
        })),
        turnItems: projection.turnItems.filter(
          (item) => !keptCommands.all().some((kept) => startedKeptCommand(item, kept)),
        ),
      };

export const keptLabel = ({ task }: Pick<KeptCommand, "task">) =>
  (task.command ?? task.description ?? task.taskId).replace(/\s+/gu, " ").slice(0, 300);

export const nukoKeptCommandsNote = (threadId: ThreadId) => {
  const kept = keptCommands.running().filter((command) => command.threadId === threadId);
  return kept.length === 0
    ? ""
    : [
        "Note: the T3 server restarted, and these background commands kept running. Ignore a notice that they stopped, and do not start them again. Each one's result arrives here as a message when it ends:",
        ...kept.map(
          (command) =>
            `- ${keptLabel(command)}\n  Output so far: ${command.output}\n  To stop it: systemctl --user stop ${command.unit}`,
        ),
      ].join("\n");
};
