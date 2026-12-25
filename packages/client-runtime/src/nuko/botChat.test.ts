import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoWaitingOnBot } from "@t3tools/contracts/nuko/botChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { createWaitingOnBotsAtom } from "./botChat.ts";

it("#56 drops what a machine last said once it is disconnected", () => {
  const far = EnvironmentId.make("env-far");
  const machine = (phase: "connected" | "offline") =>
    new Map([[far, { connection: { phase, error: null, traceId: null } }]]);
  const machines = Atom.make<ReturnType<typeof machine>>(machine("connected"));
  const studio = { threadId: ThreadId.make("bot-studio"), name: "Studio" };
  const waiting = createWaitingOnBotsAtom(machines, {
    waitingOnBots: (() =>
      Atom.make(AsyncResult.success<ReadonlyArray<NukoWaitingOnBot>>([studio]))) as never,
  })(ThreadId.make("bot-guide"));
  const registry = AtomRegistry.make();
  expect(registry.get(waiting)).toEqual([studio]);
  registry.set(machines, machine("offline"));
  expect(registry.get(waiting)).toEqual([]);
});
