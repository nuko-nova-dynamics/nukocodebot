import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  EMPTY_STANDBY_COMPOSER,
  beginStandbySend,
  discardStandbySend,
  failStandbySend,
  finishStandbySend,
  hasHeldStandbyText,
  mergeBotIdentities,
  reconcileStandbySends,
  resumeStandbySend,
  settleStandbySend,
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
  it("merges copies onto home identities, appends unknown-home copies sorted by name, and scopes by environment", () => {
    const merged = mergeBotIdentities(
      [bot("a", "Atlas"), bot("b", "Bea")],
      [copy("b", "Bea"), copy("a", "Atlas")],
    );
    expect(merged.map((e) => [e.name, e.home !== null, e.copy !== null])).toEqual([
      ["Atlas", true, true],
      ["Bea", true, true],
    ]);

    const withOrphans = mergeBotIdentities(
      [bot("a", "Atlas")],
      [copy("z", "Zed"), copy("m", "Max"), copy("a", "Atlas")],
    );
    expect(withOrphans.map((e) => e.name)).toEqual(["Atlas", "Max", "Zed"]);
    expect(withOrphans[1]).toMatchObject({ home: null, homeEnvironmentId: home, botThreadId: "m" });

    const distinctEnv = mergeBotIdentities(
      [bot("a", "Other", EnvironmentId.make("env-other"))],
      [copy("a", "Atlas")],
    );
    expect(distinctEnv.map((e) => e.name)).toEqual(["Other", "Atlas"]);
  });
});

describe("standby sends", () => {
  const id = MessageId.make("m-1");
  const typed = { ...EMPTY_STANDBY_COMPOSER, draft: "  hello  " };

  it("starts sends verbatim, returns refused sends to draft, and settles only imported exchanges", () => {
    expect(beginStandbySend({ ...typed, draft: "   " }, id).sends).toEqual([]);
    const sent = beginStandbySend(typed, id);
    expect(sent).toEqual({
      draft: "",
      chosen: false,
      sends: [{ messageId: id, text: "  hello  ", status: "sending" }],
    });

    const refused = failStandbySend({ ...sent, draft: "next" }, id, { _tag: "StandbyError" });
    expect(refused.sends).toEqual([]);
    expect(refused.draft).toBe("  hello  \nnext");
    expect(hasHeldStandbyText(refused)).toBe(true);

    const two = beginStandbySend({ ...sent, draft: "again" }, MessageId.make("m-2"));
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
    expect(reconcileStandbySends(two, view).sends.map((s) => s.messageId)).toEqual(["m-2"]);
    expect(settleStandbySend(two, id).sends.map((s) => s.messageId)).toEqual(["m-2"]);
  });

  it("tracks uncertain deliveries through retry, refused retry, returned receipt, and discard", () => {
    const lost = failStandbySend(beginStandbySend(typed, id), id, {
      _tag: "EnvironmentRpcUnavailableError",
    });
    expect(lost.sends).toEqual([{ messageId: id, text: "  hello  ", status: "uncertain" }]);
    expect(lost.draft).toBe("");

    const retrying = resumeStandbySend(lost, id);
    expect(retrying.sends).toEqual([{ messageId: id, text: "  hello  ", status: "retrying" }]);

    // Refused retry stays uncertain rather than duplicating to draft; settle clears held text.
    const refusedRetry = failStandbySend(retrying, id, { _tag: "StandbyError" });
    expect(refusedRetry).toEqual(lost);
    expect(hasHeldStandbyText(refusedRetry)).toBe(true);
    expect(hasHeldStandbyText(settleStandbySend(refusedRetry, id))).toBe(false);

    // Already-returned receipt delivers without touching new draft; discard returns text to draft.
    const retryWithDraft = resumeStandbySend({ ...lost, draft: "new draft" }, id);
    expect(
      finishStandbySend(
        retryWithDraft,
        id,
        AsyncResult.success({ status: "returned", messageId: id }),
      ),
    ).toEqual({ ...EMPTY_STANDBY_COMPOSER, draft: "new draft" });
    expect(discardStandbySend(lost, id)).toMatchObject({ draft: "  hello  ", sends: [] });
  });
});
