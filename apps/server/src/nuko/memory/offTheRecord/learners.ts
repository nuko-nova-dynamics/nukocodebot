import { memoryEngines } from "../BotMemory.ts";
import { configuredSettings, type MemorySettings } from "../config.ts";
import type { MemoryEngine } from "../engines.ts";

interface Learners {
  readonly settings: MemorySettings;
  readonly engines: () => ReadonlyArray<MemoryEngine>;
}

let current: Learners = {
  settings: configuredSettings,
  engines: () => memoryEngines(configuredSettings),
};

export const learners = (): Learners => current;

export const swapLearners = (next: Learners): (() => void) => {
  const previous = current;
  current = next;
  return () => {
    current = previous;
  };
};
