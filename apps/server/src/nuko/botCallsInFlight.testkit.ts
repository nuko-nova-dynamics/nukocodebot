/** Shared fixtures for botCallsInFlight.test.ts and its moved regression tests. */
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";

export const bot = ThreadId.make("nico");

export const previous = RunId.make("previous");

export const next = RunId.make("next");
