import type { NukoPeerConversation } from "@t3tools/client-runtime/nuko/bot-peer-chat";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { BotIdentity } from "../../bots/useBotSenders";
import { useNukoHighBurnPeerKeys } from "./useGroupChatBurn";

const home = EnvironmentId.make("env-burn");
const bot = { threadId: ThreadId.make("bot-self"), name: "Nico", avatar: null } as BotIdentity;
const NOW_MS = Date.parse("2026-12-09T18:00:00Z");

function makeGroupConversation(input: {
  readonly key: string;
  readonly members: ReadonlyArray<string>;
  readonly minutesAgo: ReadonlyArray<number>;
  readonly nowMs: number;
}): NukoPeerConversation {
  const peer = {
    key: input.key,
    threadId: ThreadId.make(`${input.key}-thread`),
    groupId: input.key,
    members: input.members.map((id) => ({ threadId: ThreadId.make(id), name: id })),
  };
  return {
    peer,
    lastAt: new Date(input.nowMs).toISOString(),
    messages: input.minutesAgo.map((minutes, index) => ({
      id: `${input.key}-${index}`,
      peer,
      direction: "from-peer" as const,
      text: "hi",
      createdAt: new Date(input.nowMs - minutes * 60_000).toISOString(),
      runId: null,
      kind: "incoming" as const,
    })),
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("memoizes high-burn keys across re-renders and avoids 60s re-renders when no pill changes", async () => {
  const busy = makeGroupConversation({
    key: "group:busy",
    members: ["a"],
    minutesAgo: [1, 5, 10, 20, 30, 50],
    nowMs: NOW_MS,
  });
  const conversations = [busy];

  let renderCount = 0;
  let lastKeys: ReadonlySet<string> = new Set();

  function Probe(props: {
    readonly tick: number;
    readonly bot: BotIdentity | null;
    readonly conversations: ReadonlyArray<NukoPeerConversation>;
  }) {
    renderCount += 1;
    lastKeys = useNukoHighBurnPeerKeys({
      homeEnvironmentId: home,
      conversations: props.conversations,
      bot: props.bot,
    });
    return <p>{[...lastKeys].join(",")}</p>;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const parseSpy = vi.spyOn(Date, "parse");

  await act(async () => root.render(<Probe tick={0} bot={bot} conversations={conversations} />));
  expect([...lastKeys]).toEqual(["group:busy"]);

  const parsesAfterMount = parseSpy.mock.calls.length;
  for (let tick = 1; tick <= 5; tick += 1) {
    await act(async () =>
      root.render(<Probe tick={tick} bot={bot} conversations={conversations} />),
    );
  }
  expect(parseSpy.mock.calls.length).toBe(parsesAfterMount);

  const rendersBeforeClock = renderCount;
  await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
  expect(renderCount).toBe(rendersBeforeClock);
  expect([...lastKeys]).toEqual(["group:busy"]);

  await act(async () => vi.advanceTimersByTimeAsync(6 * 60_000));
  expect(renderCount).toBe(rendersBeforeClock + 1);
  expect([...lastKeys]).toEqual([]);

  const parsesAfterExpiry = parseSpy.mock.calls.length;
  const rendersAfterExpiry = renderCount;
  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(parseSpy.mock.calls.length).toBe(parsesAfterExpiry);
  expect(renderCount).toBe(rendersAfterExpiry);

  await act(async () => root.unmount());
});

it("does no Date.parse or timer work on ordinary threads and quiet group chats", async () => {
  const quiet = makeGroupConversation({
    key: "group:quiet",
    members: ["a", "b"],
    minutesAgo: [5, 90],
    nowMs: NOW_MS,
  });
  const quietConversations = [quiet];

  let renderCount = 0;
  let lastKeys: ReadonlySet<string> = new Set();

  function Probe(props: {
    readonly tick: number;
    readonly bot: BotIdentity | null;
    readonly conversations: ReadonlyArray<NukoPeerConversation>;
  }) {
    renderCount += 1;
    lastKeys = useNukoHighBurnPeerKeys({
      homeEnvironmentId: home,
      conversations: props.conversations,
      bot: props.bot,
    });
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const parseSpy = vi.spyOn(Date, "parse");

  await act(async () => root.render(<Probe tick={0} bot={null} conversations={[]} />));
  expect(parseSpy).not.toHaveBeenCalled();
  const ordinaryKeys = lastKeys;

  await act(async () => root.render(<Probe tick={1} bot={null} conversations={[]} />));
  expect(lastKeys).toBe(ordinaryKeys);
  expect(parseSpy).not.toHaveBeenCalled();

  await act(async () =>
    root.render(<Probe tick={2} bot={bot} conversations={quietConversations} />),
  );
  const parsesAfterQuietMount = parseSpy.mock.calls.length;
  const rendersAfterQuietMount = renderCount;

  await act(async () =>
    root.render(<Probe tick={3} bot={bot} conversations={quietConversations} />),
  );
  expect(parseSpy.mock.calls.length).toBe(parsesAfterQuietMount);

  await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
  expect(renderCount).toBe(rendersAfterQuietMount + 1);
  expect(parseSpy.mock.calls.length).toBe(parsesAfterQuietMount);

  await act(async () => root.unmount());
});
