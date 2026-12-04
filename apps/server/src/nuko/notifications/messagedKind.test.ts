import { assert, describe, it } from "@effect/vitest";
import { RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import {
  NUKO_LIST_ONLY_MESSAGE_PREFIX,
  nukoMessagedKind,
  nukoRunContinuationChain,
  nukoShownText,
  nukoStoredPreview,
} from "./messagedKind.ts";

describe("nukoMessagedKind", () => {
  it("marks a message list only when a heartbeat's quiet wake started the turn", () => {
    const quiet = nukoMessagedKind({
      id: `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:1`,
    } as never);
    expect(quiet.nukoBotChain.messagedListOnly).toBe(true);
    // Every other turn clears it, so the next message notifies as before.
    expect(nukoMessagedKind({ id: "routine-wake:1" } as never).nukoBotChain.messagedListOnly).toBe(
      null,
    );
  });
});

describe("nukoMessagedKind priority", () => {
  it("marks a message urgent when the Bot flagged it, and a reply when Julio started the turn", () => {
    const julio = { id: "m1", createdBy: "user" } as never;
    const wake = { id: "routine-wake:2", createdBy: "system" } as never;
    expect(nukoMessagedKind(wake, null, true).nukoBotChain.messagedPriority).toBe("urgent");
    expect(nukoMessagedKind(julio).nukoBotChain.messagedPriority).toBe("reply");
    expect(nukoMessagedKind(wake).nukoBotChain.messagedPriority).toBeNull();
    // Julio steered a heartbeat's turn: a reply, and still list only by the heartbeat's rule.
    const heartbeat = { id: `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:3` } as never;
    const steered = nukoMessagedKind(heartbeat, null, false, true).nukoBotChain;
    expect(steered.messagedPriority).toBe("reply");
    expect(steered.messagedListOnly).toBe(true);
    // A nightly dream wake stays list-only even if the Bot tried to mark a message urgent.
    const dreamWake = { id: `${NUKO_LIST_ONLY_MESSAGE_PREFIX}routine-wake:dream:1` } as never;
    const dreamMsg = nukoMessagedKind(dreamWake, null, true, false).nukoBotChain;
    expect(dreamMsg.messagedListOnly).toBe(true);
    expect(dreamMsg.messagedPriority).toBeNull();
  });
});

describe("nukoShownText", () => {
  it("keeps a routine's or wake's reply private and previews what it sent", () => {
    expect(
      nukoShownText({
        chatTurn: false,
        replies: [{ text: "Private wrap-up for myself.", at: 30 }],
        sent: [{ text: "The nightly merge failed.", at: 20 }],
      }),
    ).toBe("The nightly merge failed.");
  });

  it("previews the final reply of a turn Julio started, or a later send", () => {
    const replies = [
      { text: "Looking.", at: 10 },
      { text: "Done: the build is green.", at: 40 },
      { text: "", at: 50 },
    ];
    expect(nukoShownText({ chatTurn: true, replies, sent: [] })).toBe("Done: the build is green.");
    expect(
      nukoShownText({ chatTurn: true, replies, sent: [{ text: "One more thing.", at: 60 }] }),
    ).toBe("One more thing.");
  });

  it("has nothing to preview when the run showed nothing", () => {
    expect(nukoShownText({ chatTurn: false, replies: [], sent: [] })).toBeUndefined();
  });
});

describe("nukoStoredPreview", () => {
  it("keeps the start of an ordinary message and none of one that opens with a secret", () => {
    expect(nukoStoredPreview("The build is **green**.")).toBe("The build is green.");
    // The 140-character cut would keep "api_key=abc" and drop the rest of the value.
    expect(nukoStoredPreview(`${"word ".repeat(26)}api_key=abcdef123456 is set.`)).toBeNull();
    expect(nukoStoredPreview(undefined)).toBeNull();
  });

  it("keeps a message that only names a credential file or command", () => {
    expect(nukoStoredPreview("Added the key to ~/.ssh/authorized_keys and updated .env.")).toBe(
      "Added the key to ~/.ssh/authorized_keys and updated .env.",
    );
  });
});

describe("nukoRunContinuationChain", () => {
  it.effect("queries only the active run and its restart-continuation ancestors via runIds", () =>
    Effect.gen(function* () {
      const requestedRunIds: Array<ReadonlyArray<RunId> | undefined> = [];
      const run1 = RunId.make("run-root");
      const run2 = RunId.make("run-cont");
      const runs = new Map<RunId, { id: RunId; restartContinuationOfRunId?: RunId }>([
        [run1, { id: run1 }],
        [run2, { id: run2, restartContinuationOfRunId: run1 }],
      ]);
      const records = {
        getThreadRecords: (
          _threadId: ThreadId,
          _fields: ReadonlyArray<string>,
          filter?: { runIds?: ReadonlyArray<RunId> },
        ) => {
          requestedRunIds.push(filter?.runIds);
          const ids = filter?.runIds ?? [];
          return Effect.succeed({
            runs: ids.flatMap((id) => {
              const found = runs.get(id);
              return found === undefined ? [] : [found];
            }),
          }) as never;
        },
      };
      const chain = yield* nukoRunContinuationChain(records as never, ThreadId.make("bot-1"), run2);
      assert.deepStrictEqual(
        chain.map((r) => r.id),
        [run2, run1],
      );
      assert.deepStrictEqual(requestedRunIds, [[run2], [run1]]);
    }),
  );
});
