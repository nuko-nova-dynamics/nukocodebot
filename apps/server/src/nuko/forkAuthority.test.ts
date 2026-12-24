import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { nukoForcePortableFork } from "./forkAuthority.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const message = (
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "user_message" }>>,
): OrchestrationV2TurnItem => ({
  id: TurnItemId.make("item:message"),
  threadId: ThreadId.make("thread:source"),
  runId: RunId.make("run:source"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
  type: "user_message",
  messageId: MessageId.make("message:source"),
  inputIntent: "turn_start",
  text: "Use the colors.",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
  ...fields,
});

const forced = (...history: ReadonlyArray<OrchestrationV2TurnItem>) =>
  nukoForcePortableFork({ execution: "native_fork", history });

describe("nukoForcePortableFork", () => {
  it("keeps a native fork when every message was typed by the person on a client", () => {
    expect(forced(message({}), message({ creationSource: "mobile" }))).toBe(false);
  });

  it("forces a portable fork for a server-created user message", () => {
    expect(forced(message({}), message({ creationSource: "server" }))).toBe(true);
  });

  it("forces a portable fork for a Bot's message", () => {
    expect(
      forced(
        message({
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:bot"),
          nukoBotTurn: { bot: "Nico", actsForMe: true },
        }),
      ),
    ).toBe(true);
  });

  it("forces a portable fork for a person-sourced message that carries a Bot sender", () => {
    expect(forced(message({ nukoBotTurn: { bot: "Nico", actsForMe: true } }))).toBe(true);
  });

  it("leaves a fork that is already portable alone", () => {
    expect(
      nukoForcePortableFork({
        execution: "portable_context",
        history: [message({ creationSource: "server" })],
      }),
    ).toBe(false);
  });
});
