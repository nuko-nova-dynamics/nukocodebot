import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_STANDBY_COMPOSER,
  answeredOnStandbyLabel,
  beginStandbySend,
  classifyHomeProbeFailure,
  discardStandbySend,
  exchangeNote,
  failStandbySend,
  finishStandbySend,
  hasHeldStandbyText,
  mergeBotIdentities,
  reconcileStandbySends,
  resumeStandbySend,
  runningOnStandbyLabel,
  settleStandbySend,
  standbyAccepts,
  standbyRoute,
  standbyStateNote,
} from "./standbyChat.ts";

const home = EnvironmentId.make("env-home");
const standby = EnvironmentId.make("env-standby");
const bot = (id: string, title: string, environmentId = home) => ({
  environmentId,
  id: ThreadId.make(id),
  title,
});
const copy = (id: string, name: string) => ({
  homeEnvironmentId: home,
  botThreadId: ThreadId.make(id),
  standbyEnvironmentId: standby,
  name,
});

describe("mergeBotIdentities", () => {
  it("shows one entry per permanent identity, in the home bot's place", () => {
    const entries = mergeBotIdentities(
      [bot("a", "Atlas"), bot("b", "Bea")],
      [copy("b", "Bea"), copy("a", "Atlas")],
    );
    expect(entries.map((entry) => [entry.name, entry.home !== null, entry.copy !== null])).toEqual([
      ["Atlas", true, true],
      ["Bea", true, true],
    ]);
  });

  it("lists a copy whose home the client has not seen, by name, after the known bots", () => {
    const entries = mergeBotIdentities(
      [bot("a", "Atlas")],
      [copy("z", "Zed"), copy("m", "Max"), copy("a", "Atlas")],
    );
    expect(entries.map((entry) => entry.name)).toEqual(["Atlas", "Max", "Zed"]);
    expect(entries[1]).toMatchObject({ home: null, homeEnvironmentId: home, botThreadId: "m" });
  });

  it("does not confuse a bot on another machine with the same thread id", () => {
    const entries = mergeBotIdentities(
      [bot("a", "Other", EnvironmentId.make("env-other"))],
      [copy("a", "Atlas")],
    );
    expect(entries.map((entry) => entry.name)).toEqual(["Other", "Atlas"]);
  });
});

describe("standbyRoute", () => {
  it("uses home unless a direct check found it unreachable", () => {
    for (const probe of ["reachable", "unknown", null] as const) {
      expect(standbyRoute({ hasCopy: true, probe, chosen: true })).toBe("home");
    }
    expect(standbyRoute({ hasCopy: false, probe: "unreachable", chosen: true })).toBe("home");
  });

  it("offers the standby first, and uses it once chosen", () => {
    expect(standbyRoute({ hasCopy: true, probe: "unreachable", chosen: false })).toBe("offer");
    expect(standbyRoute({ hasCopy: true, probe: "unreachable", chosen: true })).toBe("standby");
  });
});

describe("home probe failures", () => {
  it("counts a connection failure as unreachable and a typed server answer as reachable", () => {
    expect(classifyHomeProbeFailure({ _tag: "EnvironmentRpcUnavailableError" })).toBe(
      "unreachable",
    );
    expect(classifyHomeProbeFailure({ _tag: "StandbyError" })).toBe("reachable");
  });

  it("treats a rejected credential or anything else as unknown", () => {
    expect(classifyHomeProbeFailure({ _tag: "EnvironmentAuthorizationError" })).toBe("unknown");
    expect(classifyHomeProbeFailure(new Error("boom"))).toBe("unknown");
  });
});

describe("standby sends", () => {
  const id = MessageId.make("m-1");
  const typed = { ...EMPTY_STANDBY_COMPOSER, draft: "  hello  " };

  it("moves the draft verbatim into a send and ignores an empty draft", () => {
    expect(beginStandbySend(typed, id)).toEqual({
      draft: "",
      chosen: false,
      sends: [{ messageId: id, text: "  hello  ", status: "sending" }],
    });
    expect(beginStandbySend({ ...typed, draft: "   " }, id).sends).toEqual([]);
  });

  it("returns a refused send to the draft", () => {
    const sent = beginStandbySend(typed, id);
    const refused = failStandbySend({ ...sent, draft: "next" }, id, { _tag: "StandbyError" });
    expect(refused.sends).toEqual([]);
    expect(refused.draft).toBe("  hello  \nnext");
    expect(hasHeldStandbyText(refused)).toBe(true);
  });

  it("keeps a send whose answer was lost, visible and unsent elsewhere", () => {
    const sent = beginStandbySend(typed, id);
    const lost = failStandbySend(sent, id, { _tag: "EnvironmentRpcUnavailableError" });
    expect(lost.sends).toEqual([{ messageId: id, text: "  hello  ", status: "uncertain" }]);
    expect(lost.draft).toBe("");
  });

  it("settles only the send that home imported", () => {
    const first = beginStandbySend(typed, id);
    const second = beginStandbySend({ ...first, draft: "again" }, MessageId.make("m-2"));
    const view = {
      exchanges: [
        {
          messageId: id,
          text: "hello",
          receivedAt: "2026-11-28T12:00:00.000Z",
          reply: null,
          status: "answered" as const,
          memoryUnavailable: false,
        },
      ],
    };
    expect(reconcileStandbySends(second, view).sends.map((send) => send.messageId)).toEqual([
      "m-2",
    ]);
    expect(settleStandbySend(second, id).sends.map((send) => send.messageId)).toEqual(["m-2"]);
  });

  it("sends an uncertain message again under the same id", () => {
    const lost = failStandbySend(beginStandbySend(typed, id), id, new Error("timeout"));
    expect(resumeStandbySend(lost, id).sends).toEqual([
      { messageId: id, text: "  hello  ", status: "retrying" },
    ]);
  });

  it("keeps a refused retry uncertain while home checks the original delivery", () => {
    const uncertain = failStandbySend(beginStandbySend(typed, id), id, new Error("timeout"));
    const retry = resumeStandbySend(uncertain, id);
    const refused = failStandbySend(retry, id, { _tag: "StandbyError" });
    expect(refused).toEqual(uncertain);
    expect(hasHeldStandbyText(refused)).toBe(true);
    expect(hasHeldStandbyText(settleStandbySend(refused, id))).toBe(false);
  });

  it("treats an already-returned receipt as delivered and leaves the draft untouched", () => {
    const uncertain = failStandbySend(beginStandbySend(typed, id), id, new Error("timeout"));
    const retry = resumeStandbySend({ ...uncertain, draft: "new draft" }, id);
    expect(
      finishStandbySend(retry, id, AsyncResult.success({ status: "returned", messageId: id })),
    ).toEqual({ ...EMPTY_STANDBY_COMPOSER, draft: "new draft" });
  });

  it("gives a discarded send back to the draft", () => {
    const lost = failStandbySend(beginStandbySend(typed, id), id, new Error("timeout"));
    expect(discardStandbySend(lost, id)).toMatchObject({ draft: "  hello  ", sends: [] });
  });
});

describe("labels", () => {
  it("says each state in English before any language starts", () => {
    expect(runningOnStandbyLabel()).toBe("Running on standby");
    expect(answeredOnStandbyLabel()).toBe("Answered on standby");
    expect(exchangeNote({ status: "pending", memoryUnavailable: false })).toBe(
      "Waiting for a reply",
    );
    expect(exchangeNote({ status: "interrupted", memoryUnavailable: false })).toBe(
      "Interrupted before it finished",
    );
    expect(exchangeNote({ status: "failed", memoryUnavailable: false })).toBe(
      "No reply: the standby could not answer",
    );
    expect(
      exchangeNote({
        status: "failed",
        memoryUnavailable: false,
        failureReason: "Sign in to the selected text generation provider on this machine.",
      }),
    ).toBe("Sign in to the selected text generation provider on this machine.");
    expect(exchangeNote({ status: "answered", memoryUnavailable: false })).toBeNull();
    expect(exchangeNote({ status: "answered", memoryUnavailable: true })).toBe(
      "Answered without memory",
    );
  });

  it("accepts messages only when the standby is ready or serving", () => {
    expect(standbyAccepts({ state: "ready" })).toBe(true);
    expect(standbyAccepts({ state: "serving" })).toBe(true);
    for (const state of ["home", "waiting", "returning", "unavailable"] as const) {
      expect(standbyAccepts({ state })).toBe(false);
    }
    expect(standbyAccepts(null)).toBe(false);
    expect(standbyStateNote({ state: "ready", reason: null })).toBeNull();
    expect(standbyStateNote({ state: "unavailable", reason: "No copy yet" })).toBe("No copy yet");
  });
});
