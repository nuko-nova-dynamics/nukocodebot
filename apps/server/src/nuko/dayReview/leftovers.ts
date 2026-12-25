import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as DeviceService from "../../device/DeviceService.ts";
import type * as PreviewManager from "../../preview/Manager.ts";
import type * as PortScanner from "../../preview/PortScanner.ts";
import type { LeftoverProbe } from "./collector.ts";
import type { DayReviewLeftover, DayReviewLeftoverCheck } from "./types.ts";

const UNAVAILABLE = "the routine runner has no access to it on this server";

/**
 * Reads what this server holds in memory about a thread's simulators, preview tabs and dev
 * servers. A service the caller could not reach is reported as not checked.
 */
export const makeLeftoverProbe =
  (services: {
    readonly devices: Option.Option<DeviceService.DeviceService["Service"]>;
    readonly previews: Option.Option<PreviewManager.PreviewManager["Service"]>;
    readonly ports: Option.Option<PortScanner.PortDiscovery["Service"]>;
  }): LeftoverProbe =>
  (endedThreadIds) =>
    Effect.gen(function* () {
      const leftovers: Array<DayReviewLeftover> = [];
      const checks: Array<DayReviewLeftoverCheck> = [];
      const ids = endedThreadIds.map((id) => ThreadId.make(id));

      if (Option.isSome(services.devices)) {
        const devices = services.devices.value;
        for (const threadId of ids) {
          for (const session of yield* devices.sessionsForThread(threadId)) {
            leftovers.push({
              source: "simulator or emulator",
              threadId,
              detail: `${session.platform} ${session.deviceId} opened ${session.openedAt}`,
            });
          }
        }
        checks.push({ source: "simulators and emulators", checked: true });
      } else {
        checks.push({ source: "simulators and emulators", checked: false, reason: UNAVAILABLE });
      }

      if (Option.isSome(services.previews)) {
        const previews = services.previews.value;
        for (const threadId of ids) {
          const { sessions } = yield* previews.list({ threadId });
          for (const session of sessions) {
            leftovers.push({ source: "preview tab", threadId, detail: session.tabId });
          }
        }
        checks.push({ source: "preview tabs", checked: true });
      } else {
        checks.push({ source: "preview tabs", checked: false, reason: UNAVAILABLE });
      }

      if (Option.isSome(services.ports)) {
        const ended = new Set<string>(endedThreadIds);
        for (const server of yield* services.ports.value.scan()) {
          const owner = server.agent?.threadId ?? server.terminal?.threadId;
          if (owner !== undefined && ended.has(owner)) {
            leftovers.push({
              source: "dev server",
              threadId: owner,
              detail: `${server.processName ?? "process"} on port ${server.port}`,
            });
          }
        }
        checks.push({ source: "dev servers", checked: true });
      } else {
        checks.push({ source: "dev servers", checked: false, reason: UNAVAILABLE });
      }
      return { leftovers, checks };
    });
