import {
  botChatRunIds,
  botOwnerJoinOrdinals,
  EnvironmentId,
  isBotChatMessage,
  isBotPeerMessage,
  nukoBotGroupKey,
  nukoBotGroupMemberKey,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  createPeerGapBuffer,
  nukoExtractPeerChat,
  nukoOutboundHandoffText,
  nukoPeerKey,
  nukoStripBotAnswerPrefix,
  type NukoPeerScanEntry,
} from "./botPeerChat.ts";
import { nukoBotReplies, type NukoBotReplyLine } from "./botTranscript.ts";

const at = (minute: number) => `2026-12-08T12:${String(minute).padStart(2, "0")}:00.000Z`;
const homeEnv = EnvironmentId.make("env-home");
const remoteEnv = EnvironmentId.make("env-laptop");
const nicoId = ThreadId.make("bot-nico");
const studioId = ThreadId.make("bot-studio");
const decodeOwnerJoinWire = Schema.decodeSync(
  Schema.Struct({
    nukoOwnerInputOrdinals: OrchestrationV2ThreadProjection.fields.nukoOwnerInputOrdinals,
  }),
);

describe("isBotPeerMessage & isBotChatMessage classification", () => {
  it("classifies human, guest, routine, wake, thread-move, and peer messages cleanly", () => {
    expect(isBotChatMessage({ createdBy: "user" })).toBe(true);
    expect(isBotPeerMessage({ createdBy: "user" } as never)).toBe(false);

    // Routine prompt stays private (neither human chat nor peer).
    expect(isBotChatMessage({ createdBy: "user", scheduledTaskId: "task-1" })).toBe(false);
    expect(isBotPeerMessage({ scheduledTaskId: "task-1", senderThreadId: nicoId })).toBe(false);

    // System wake stays private (neither human chat nor peer).
    expect(isBotChatMessage({ createdBy: "system" })).toBe(false);
    expect(isBotPeerMessage({})).toBe(false);

    // Incoming Bot-to-Bot message or automatic reply goes to peer lane, not main chat.
    expect(isBotPeerMessage({ senderThreadId: nicoId })).toBe(true);
    expect(isBotChatMessage({ createdBy: "agent", senderThreadId: nicoId })).toBe(false);
    expect(isBotChatMessage({ createdBy: "user", senderThreadId: nicoId })).toBe(false);

    // Linked Bot message goes to peer lane, not main chat.
    const linked = { environmentId: remoteEnv, threadId: nicoId, title: "Nico" };
    expect(isBotPeerMessage({ linkedSender: linked })).toBe(true);
    expect(isBotChatMessage({ createdBy: "agent", linkedSender: linked })).toBe(false);

    // Thread move continuation divider carries linkedSender provenance but is NOT a peer message.
    const moveMsg = {
      id: "thread:import:deadbeef01:continue",
      createdBy: "user",
      linkedSender: linked,
    };
    expect(isBotPeerMessage(moveMsg)).toBe(false);
    expect(isBotChatMessage(moveMsg)).toBe(true);
  });
});

describe("nukoStripBotAnswerPrefix & nukoOutboundHandoffText", () => {
  it("strips the replyToSender boilerplate while keeping standalone notices intact", () => {
    expect(nukoStripBotAnswerPrefix("Acme's answer to your message:\n\nDraft is ready.")).toBe(
      "Draft is ready.",
    );
    expect(
      nukoStripBotAnswerPrefix(
        "Acme's answer to your message, cut at 20000 characters (read it with t3_thread_read, threadId bot-acme for the rest):\n\nLong report",
      ),
    ).toBe("Long report");
    const notice =
      "Acme finished the turn your message started. It also answered other requests in it, so read it with t3_thread_read, threadId bot-studio.";
    expect(nukoStripBotAnswerPrefix(notice)).toBe(notice);
    expect(nukoStripBotAnswerPrefix("Plain message from Nico")).toBe("Plain message from Nico");
  });

  it("prefers full dynamic_tool input.message over clipped handoff fallback text", () => {
    expect(
      nukoOutboundHandoffText(
        {
          type: "dynamic_tool",
          input: { bot: "Acme", message: "Full first line\n\nSecond paragraph details." },
        } as never,
        "Full first line",
      ),
    ).toBe("Full first line\n\nSecond paragraph details.");
    expect(nukoOutboundHandoffText(undefined, "Clipped fallback")).toBe("Clipped fallback");
  });
});

describe("nukoExtractPeerChat", () => {
  it("keeps the peer input private and shows the requesting Bot's final relay in the owner's chat", () => {
    const incoming = {
      kind: "user",
      id: "peer",
      messageId: "nuko-bot-reply:owner:3681:studio",
      runId: "1299",
      text: "Internal details",
      createdAt: at(1),
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: nicoId,
    } as const;
    const final = {
      kind: "assistant",
      id: "answer",
      runId: "1299",
      text: "Use a fresh task.",
      createdAt: at(2),
    } as const;
    const relay = nukoExtractPeerChat([incoming, final], { activeRunId: null });
    expect([...relay.entryPeerMessage.keys()]).toEqual(["peer"]);
    expect([...relay.humanFinalReplyIds]).toEqual(["answer"]);
    const ordinary = nukoExtractPeerChat(
      [{ ...incoming, messageId: "nuko-bot-reply:3681:studio" }, final],
      { activeRunId: null },
    );
    expect([...ordinary.humanFinalReplyIds]).toEqual([]);
  });

  it("routes incoming Bot messages, outbound handoffs, and peer-turn replies into peer conversations", () => {
    const rHuman = RunId.make("run-human");
    const rPeer = RunId.make("run-peer");
    const rReplyBack = RunId.make("run-reply-back");

    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "u-1",
        messageId: "u-1",
        runId: rHuman,
        text: "Yes, send it",
        createdAt: at(1),
        createdBy: "user",
      },
      {
        kind: "assistant",
        id: "a-1",
        runId: rHuman,
        text: "Sent to Sam.",
        createdAt: at(2),
      },
      // Nico asks Acme -> Acme asks Acme -> Acme replies to Nico.
      {
        kind: "user",
        id: "p-nico-1",
        messageId: "p-nico-1",
        runId: rPeer,
        text: "Hey Acme! Check Sam's email.",
        createdAt: at(5),
        createdBy: "agent",
        senderThreadId: nicoId,
      },
      {
        kind: "handoff",
        id: "h-studio-1",
        runId: rPeer,
        threadId: studioId,
        name: "Acme",
        text: "Check the live stream schedule for Sam.",
        createdAt: at(6),
      },
      {
        kind: "assistant",
        id: "a-peer-1",
        runId: rPeer,
        text: "I sent you the findings and draft reply.",
        createdAt: at(7),
      },
      // Acme answers Acme back.
      {
        kind: "user",
        id: "p-studio-1",
        messageId: "p-studio-1",
        runId: rReplyBack,
        text: "Acme's answer to your message:\n\nLive stream is up.",
        createdAt: at(9),
        createdBy: "agent",
        senderThreadId: studioId,
      },
      {
        kind: "assistant",
        id: "a-peer-2",
        runId: rReplyBack,
        text: "Noted, preparing card for Alex.",
        createdAt: at(10),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      homeEnvironmentId: homeEnv,
    });

    expect([...extracted.peerMessageIds]).toEqual(["p-nico-1", "p-studio-1"]);
    expect([...extracted.peerHandoffIds]).toEqual(["h-studio-1"]);
    expect([...extracted.peerOnlyRunIds]).toEqual([rPeer, rReplyBack]);
    expect(extracted.entryPeerMessage.has("u-1")).toBe(false);
    expect(extracted.entryPeerMessage.has("a-1")).toBe(false);

    // Most recently active peer first: Acme (at 10), then Nico (at 7).
    expect(extracted.conversations.map((c) => c.peer.key)).toEqual([
      nukoPeerKey(studioId),
      nukoPeerKey(nicoId),
    ]);

    const studioConv = extracted.conversations[0]!;
    expect(studioConv.peer.name).toBe("Acme");
    expect(studioConv.peer.isBot).toBe(true);
    expect(studioConv.messages.map((m) => [m.direction, m.kind, m.text])).toEqual([
      ["to-peer", "handoff", "Check the live stream schedule for Sam."],
      ["from-peer", "incoming", "Live stream is up."],
      ["to-peer", "reply", "Noted, preparing card for Alex."],
    ]);

    const nicoConv = extracted.conversations[1]!;
    expect(nicoConv.messages.map((m) => [m.direction, m.kind, m.text])).toEqual([
      ["from-peer", "incoming", "Hey Acme! Check Sam's email."],
      ["to-peer", "reply", "I sent you the findings and draft reply."],
    ]);

    // Collapsing the whole contiguous gap produces ONE marker per peer (not 4 interleaved markers).
    const gap = createPeerGapBuffer();
    for (const id of ["p-nico-1", "h-studio-1", "a-peer-1", "p-studio-1", "a-peer-2"]) {
      const msg = extracted.entryPeerMessage.get(id);
      if (msg) gap.add(msg);
    }
    const markers = gap.flush();
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({
      peer: { key: nukoPeerKey(nicoId) },
      messageCount: 2,
      receivedCount: 1,
      sentCount: 1,
      anchorMessageId: "p-nico-1",
    });
    expect(markers[1]).toMatchObject({
      peer: { key: nukoPeerKey(studioId), name: "Acme" },
      messageCount: 3,
      receivedCount: 1,
      sentCount: 2,
      anchorMessageId: "h-studio-1",
    });
  });

  it("keeps human steer and final reply in main chat while moving pre-steer peer exchange to peer lane", () => {
    const rMixed = RunId.make("run-mixed");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "p-1",
        messageId: "p-1",
        runId: rMixed,
        text: "Status on deploy?",
        createdAt: at(1),
        createdBy: "agent",
        senderThreadId: nicoId,
      },
      {
        kind: "assistant",
        id: "a-for-nico",
        runId: rMixed,
        text: "Deploy is green.",
        createdAt: at(2),
      },
      {
        kind: "user",
        id: "alex-steer",
        messageId: "alex-steer",
        runId: rMixed,
        text: "Also check staging for me",
        createdAt: at(3),
        createdBy: "user",
        inputIntent: "steer",
      },
      {
        kind: "assistant",
        id: "a-for-owner",
        runId: rMixed,
        text: "Staging is green too.",
        createdAt: at(4),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, { activeRunId: null });
    expect(extracted.peerRunIds.has(rMixed)).toBe(true);
    // Mixed run has a human steer, so it is NOT peer-only.
    expect(extracted.peerOnlyRunIds.has(rMixed)).toBe(false);
    // Pre-steer answer to Nico stays in the Bot-to-Bot lane; final reply to Alex stays out of it.
    expect(extracted.entryPeerMessage.has("p-1")).toBe(true);
    expect(extracted.entryPeerMessage.has("a-for-nico")).toBe(true);
    expect(extracted.entryPeerMessage.has("alex-steer")).toBe(false);
    expect(extracted.entryPeerMessage.has("a-for-owner")).toBe(false);
  });

  it("groups linked cross-machine handoffs and incoming linked replies into one conversation", () => {
    const rOut = RunId.make("run-out");
    const rIn = RunId.make("run-in");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "handoff",
        id: "h-remote",
        runId: rOut,
        threadId: nicoId,
        environmentId: remoteEnv,
        name: "Nico",
        text: "Can you run the build on laptop?",
        createdAt: at(1),
      },
      {
        kind: "user",
        id: "p-remote",
        messageId: "p-remote",
        runId: rIn,
        text: "Nico's answer to your message:\n\nBuild passed.",
        createdAt: at(2),
        createdBy: "agent",
        linkedSender: {
          environmentId: remoteEnv,
          threadId: nicoId,
          title: "Nico",
          nukoBot: { avatar: { shape: "cat", color: "#f8a01c" } },
        },
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      homeEnvironmentId: homeEnv,
    });
    expect(extracted.conversations).toHaveLength(1);
    const conv = extracted.conversations[0]!;
    expect(conv.peer).toMatchObject({
      key: `${remoteEnv}:${nicoId}`,
      environmentId: remoteEnv,
      threadId: nicoId,
      name: "Nico",
      isBot: true,
      avatar: { shape: "cat", color: "#f8a01c" },
    });
    expect(conv.messages.map((m) => m.text)).toEqual([
      "Can you run the build on laptop?",
      "Build passed.",
    ]);
  });

  it("keeps Alex's first-steer answer in main chat when Alex steers a peer-started run twice", () => {
    const rMixed = RunId.make("run-double-steer");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "p-1",
        messageId: "p-1",
        runId: rMixed,
        text: "Check the logs.",
        createdAt: at(1),
        createdBy: "agent",
        senderThreadId: nicoId,
      },
      {
        kind: "assistant",
        id: "a-peer",
        runId: rMixed,
        text: "Logs are clean.",
        createdAt: at(2),
      },
      {
        kind: "user",
        id: "owner-1",
        messageId: "owner-1",
        runId: rMixed,
        text: "What about metrics?",
        createdAt: at(3),
        createdBy: "user",
        inputIntent: "steer",
      },
      {
        kind: "assistant",
        id: "a-owner-1",
        runId: rMixed,
        text: "Metrics are normal.",
        createdAt: at(4),
      },
      {
        kind: "user",
        id: "owner-2",
        messageId: "owner-2",
        runId: rMixed,
        text: "And alerts?",
        createdAt: at(5),
        createdBy: "user",
        inputIntent: "steer",
      },
      {
        kind: "assistant",
        id: "a-owner-2",
        runId: rMixed,
        text: "Zero alerts.",
        createdAt: at(6),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, { activeRunId: null });
    expect(extracted.entryPeerMessage.has("p-1")).toBe(true);
    expect(extracted.entryPeerMessage.has("a-peer")).toBe(true);
    expect(extracted.entryPeerMessage.has("a-owner-1")).toBe(false);
    expect(extracted.entryPeerMessage.has("a-owner-2")).toBe(false);
    expect(extracted.humanAnsweredReplyIds.has("a-owner-1")).toBe(true);
    expect(extracted.humanFinalReplyIds.has("a-owner-2")).toBe(true);
  });

  it("shows the final reply of a live restart-continued human chat run derived from run ancestry without pre-seeded nukoChatRunIds", () => {
    const rOriginal = RunId.make("run-1");
    const rResumed = RunId.make("run-resumed-human");
    const liveChatRunIds = botChatRunIds({
      messages: [
        {
          id: "u-1",
          role: "user",
          runId: rOriginal,
          createdBy: "user",
          creationSource: "mobile",
        },
        {
          id: "message:restart-continuation:run-1",
          role: "user",
          runId: rResumed,
          createdBy: "agent",
          creationSource: "server",
        },
      ],
      runs: [{ id: rOriginal }, { id: rResumed, restartContinuationOfRunId: rOriginal }],
    });
    expect(liveChatRunIds.has(rResumed)).toBe(true);

    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "message:restart-continuation:run-1",
        messageId: "message:restart-continuation:run-1",
        runId: rResumed,
        text: "Continue where you left off. Your last turn was cut short.",
        createdAt: at(1),
        createdBy: "agent",
        creationSource: "server",
      },
      {
        kind: "assistant",
        id: "a-resumed-final",
        runId: rResumed,
        text: "Proxy is back up.",
        createdAt: at(2),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      knownHumanChatRunIds: liveChatRunIds,
    });
    expect(extracted.humanFinalReplyIds.has("a-resumed-final")).toBe(true);
    expect(extracted.entryPeerMessage.has("a-resumed-final")).toBe(false);
  });

  it("excludes background continuations and settled-turn cancelled-work restart notices from botChatRunIds while keeping interrupted restarts", () => {
    const rHuman = RunId.make("run-human-1");
    const rHumanSubagentWake = RunId.make("run-human-subagent-wake");
    const rLegacyChatOwnedWake = RunId.make("run-aged-out-parent-wake");
    const rInterruptedRestart = RunId.make("run-interrupted-restart");
    const rSettledRestartFlagged = RunId.make("run-settled-restart-flagged");
    const rSettledRestartLegacy = RunId.make("run-settled-restart-legacy");
    const rRoutine = RunId.make("run-routine-1");
    const rRoutineSubagentWake = RunId.make("run-routine-subagent-wake");
    const chatRunIds = botChatRunIds({
      messages: [
        {
          id: "u-human",
          role: "user",
          runId: rHuman,
          createdBy: "user",
          creationSource: "web",
        },
        {
          id: "u-human-subagent",
          role: "user",
          runId: rHumanSubagentWake,
          createdBy: "agent",
          creationSource: "provider",
        },
        {
          id: `message:restart-continuation:${rHuman}`,
          role: "user",
          runId: rInterruptedRestart,
          createdBy: "agent",
          creationSource: "server",
          text: "Continue where you left off. Your last turn was cut short.",
          notification: { summary: "T3 Code restarted and resumed this turn" },
        },
        {
          id: `message:restart-continuation:${rInterruptedRestart}`,
          role: "user",
          runId: rSettledRestartLegacy,
          createdBy: "agent",
          creationSource: "server",
          text: "Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- subagent: Continue where you left off. (id a1)",
          notification: { summary: "T3 Code restarted and stopped background work" },
        },
        {
          id: "routine-wake:sentry",
          role: "user",
          runId: rRoutine,
          createdBy: "agent",
          creationSource: "server",
        },
        {
          id: "u-routine-subagent",
          role: "user",
          runId: rRoutineSubagentWake,
          createdBy: "agent",
          creationSource: "provider",
        },
      ],
      runs: [
        { id: rHuman },
        { id: rHumanSubagentWake, backgroundContinuationOfRunId: rHuman },
        { id: rLegacyChatOwnedWake, nukoBotChatOwned: true },
        {
          id: rInterruptedRestart,
          userMessageId: `message:restart-continuation:${rHuman}`,
          restartContinuationOfRunId: rHuman,
        },
        {
          id: rSettledRestartFlagged,
          restartContinuationOfRunId: rHuman,
          restartBackgroundWorkOnly: true,
        },
        {
          id: rSettledRestartLegacy,
          userMessageId: `message:restart-continuation:${rInterruptedRestart}`,
          restartContinuationOfRunId: rInterruptedRestart,
        },
        { id: rRoutine },
        { id: rRoutineSubagentWake, backgroundContinuationOfRunId: rRoutine },
      ],
    });
    expect(chatRunIds.has(rHuman)).toBe(true);
    expect(chatRunIds.has(rInterruptedRestart)).toBe(true);
    expect(chatRunIds.has(rHumanSubagentWake)).toBe(false);
    expect(chatRunIds.has(rLegacyChatOwnedWake)).toBe(false);
    expect(chatRunIds.has(rSettledRestartFlagged)).toBe(false);
    expect(chatRunIds.has(rSettledRestartLegacy)).toBe(false);
    expect(chatRunIds.has(rRoutine)).toBe(false);
    expect(chatRunIds.has(rRoutineSubagentWake)).toBe(false);
  });

  it("does not label peer-run commentary or tool-followed narration as a sent peer reply", () => {
    const rLabelled = RunId.make("run-commentary-labelled");
    const rUnlabelled = RunId.make("run-commentary-unlabelled");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "p-labelled",
        messageId: "p-labelled",
        runId: rLabelled,
        text: "Look up invoice 42.",
        createdAt: at(1),
        createdBy: "agent",
        senderThreadId: nicoId,
      },
      {
        kind: "assistant",
        id: "a-commentary",
        runId: rLabelled,
        text: "Checking the ledger now...",
        createdAt: at(2),
        phase: "commentary",
      },
      { kind: "work", runId: rLabelled },
      {
        kind: "user",
        id: "p-unlabelled",
        messageId: "p-unlabelled",
        runId: rUnlabelled,
        text: "Look up invoice 43.",
        createdAt: at(3),
        createdBy: "agent",
        senderThreadId: studioId,
      },
      {
        kind: "assistant",
        id: "a-narration",
        runId: rUnlabelled,
        text: "Opening the invoice table...",
        createdAt: at(4),
      },
      { kind: "work", runId: rUnlabelled },
    ];

    const extracted = nukoExtractPeerChat(entries, { activeRunId: null });
    expect(extracted.entryPeerMessage.has("a-commentary")).toBe(false);
    expect(extracted.entryPeerMessage.has("a-narration")).toBe(false);
    expect(extracted.conversations.map((c) => c.messages.map((m) => m.id))).toEqual([
      ["p-unlabelled"],
      ["p-labelled"],
    ]);
  });

  it("keeps the owner's earlier reply visible when paging unloads the opening message", () => {
    const run = RunId.make("run-owner-open");
    const owner: NukoPeerScanEntry = {
      kind: "user",
      id: "open",
      messageId: "open",
      runId: run,
      ordinal: 0,
      text: "open",
      createdAt: at(1),
      createdBy: "user",
    };
    const answer: NukoPeerScanEntry = {
      kind: "assistant",
      id: "answer",
      runId: run,
      ordinal: 2,
      text: "Answer",
      createdAt: at(2),
    };
    const steer: NukoPeerScanEntry = {
      kind: "user",
      id: "steer",
      messageId: "steer",
      runId: run,
      ordinal: 4,
      text: "steer",
      createdAt: at(3),
      createdBy: "user",
      inputIntent: "steer",
    };
    const full = nukoExtractPeerChat([owner, answer, steer], { activeRunId: null });
    expect([...full.humanAnsweredReplyIds]).toEqual(["answer"]);
    expect([...full.humanFinalReplyIds]).toEqual(["answer"]);
    const windowed = nukoExtractPeerChat([answer, steer], {
      activeRunId: null,
      knownHumanChatRunIds: new Set([run]),
      knownOwnerInputOrdinals: { [run]: 0 },
    });
    expect([...windowed.humanAnsweredReplyIds]).toEqual(["answer"]);
    expect([...windowed.humanFinalReplyIds]).toEqual(["answer"]);
  });

  it("keeps an owner-owned wake's result visible after the owner steers that wake", () => {
    const ownerRun = RunId.make("run-owner-launch");
    const wakeRun = RunId.make("run-owner-wake");
    const ownerEntries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "launch",
        messageId: "launch",
        runId: ownerRun,
        ordinal: 0,
        text: "Run the eval in the background",
        createdAt: at(1),
        createdBy: "user",
      },
      {
        kind: "assistant",
        id: "started",
        runId: ownerRun,
        ordinal: 1,
        text: "Started it.",
        createdAt: at(2),
      },
    ];
    const wakeEntries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "wake",
        messageId: "wake",
        runId: wakeRun,
        ordinal: 10,
        text: "Background task finished",
        createdAt: at(10),
        createdBy: "system",
      },
      {
        kind: "assistant",
        id: "result",
        runId: wakeRun,
        ordinal: 11,
        text: "| model | score |",
        createdAt: at(11),
        phase: "final_answer",
      },
      {
        kind: "user",
        id: "steer",
        messageId: "steer",
        runId: wakeRun,
        ordinal: 12,
        text: "Also add latency",
        createdAt: at(12),
        createdBy: "user",
        inputIntent: "steer",
      },
      {
        kind: "assistant",
        id: "latency",
        runId: wakeRun,
        ordinal: 13,
        text: "Latency added.",
        createdAt: at(13),
        phase: "final_answer",
      },
    ];
    const projection = {
      messages: [
        { id: "launch", role: "user", runId: ownerRun, createdBy: "user" },
        {
          id: "wake",
          role: "user",
          runId: wakeRun,
          createdBy: "system",
          notification: { summary: "Background task finished", outcome: "completed" },
        },
        { id: "steer", role: "user", runId: wakeRun, createdBy: "user" },
      ],
      runs: [
        { id: ownerRun },
        { id: wakeRun, userMessageId: "wake", backgroundContinuationOfRunId: ownerRun },
      ],
    };
    const ownerJoins = botOwnerJoinOrdinals(projection);
    const options = {
      activeRunId: null,
      knownHumanChatRunIds: botChatRunIds(projection),
      knownOwnerInputOrdinals: ownerJoins,
    };
    const full = nukoExtractPeerChat([...ownerEntries, ...wakeEntries], options);
    expect([...full.humanAnsweredReplyIds]).toContain("result");
    expect([...full.humanFinalReplyIds]).toContain("latency");
    const windowed = nukoExtractPeerChat(wakeEntries, options);
    expect([...windowed.humanAnsweredReplyIds]).toContain("result");

    const lines: NukoBotReplyLine[] = wakeEntries.map((entry) =>
      entry.kind === "user"
        ? {
            role: "user",
            id: entry.id,
            runId: entry.runId,
            ordinal: entry.ordinal,
            text: entry.text,
          }
        : {
            role: "assistant",
            id: entry.kind === "assistant" ? entry.id : "",
            runId: entry.kind === "assistant" ? entry.runId : null,
            ordinal: entry.ordinal,
            text: entry.kind === "assistant" ? entry.text : "",
            phase: "final_answer",
          },
    );
    const shown = nukoBotReplies(lines, new Set(["steer"]), ownerJoins);
    expect([...shown.answered]).toEqual(["result"]);
    expect([...shown.last]).toEqual(["latency"]);
  });

  it("shows an owner-owned wake's result when its parent run is outside the loaded window", () => {
    const ownerRun = RunId.make("run-window-owner");
    const wakeRun = RunId.make("run-window-wake");
    const wire = decodeOwnerJoinWire({ nukoOwnerInputOrdinals: { [wakeRun]: -1 } });
    const windowed = {
      messages: [{ id: "join", role: "user", runId: wakeRun, createdBy: "user" }],
      runs: [{ id: wakeRun, userMessageId: "wake", backgroundContinuationOfRunId: ownerRun }],
      ...wire,
    };
    const ownerJoins = botOwnerJoinOrdinals(windowed);
    expect(ownerJoins[wakeRun]).toBe(-1);
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "assistant",
        id: "result",
        runId: wakeRun,
        ordinal: 11,
        text: "| model | score |",
        createdAt: at(11),
        phase: "final_answer",
      },
      {
        kind: "user",
        id: "join",
        messageId: "join",
        runId: wakeRun,
        ordinal: 12,
        text: "Also add latency",
        createdAt: at(12),
        createdBy: "user",
        inputIntent: "steer",
      },
      {
        kind: "assistant",
        id: "latency",
        runId: wakeRun,
        ordinal: 13,
        text: "Latency added.",
        createdAt: at(13),
        phase: "final_answer",
      },
    ];
    const peer = nukoExtractPeerChat(entries, {
      activeRunId: null,
      knownHumanChatRunIds: botChatRunIds({ ...windowed, nukoChatRunIds: [wakeRun] }),
      knownOwnerInputOrdinals: ownerJoins,
    });
    expect([...peer.humanAnsweredReplyIds]).toEqual(["result"]);
    expect([...peer.humanFinalReplyIds]).toEqual(["latency"]);
    const shown = nukoBotReplies(
      [
        { role: "assistant", id: "result", runId: wakeRun, ordinal: 11, text: "| model | score |" },
        { role: "user", id: "join", runId: wakeRun, ordinal: 12, text: "Also add latency" },
        { role: "assistant", id: "latency", runId: wakeRun, ordinal: 13, text: "Latency added." },
      ],
      new Set(["join"]),
      ownerJoins,
    );
    expect([...shown.answered]).toEqual(["result"]);
  });

  it("prefers the server's owner join over a lineage the window cannot see", () => {
    const ownerRun = RunId.make("run-notice-owner");
    const noticeRun = RunId.make("run-notice-restart");
    const windowed = {
      messages: [{ id: "join", role: "user", runId: noticeRun, createdBy: "user" }],
      runs: [
        {
          id: noticeRun,
          userMessageId: "message:restart-continuation:run-notice-owner",
          restartContinuationOfRunId: ownerRun,
        },
      ],
      nukoChatRunIds: [ownerRun, noticeRun],
      nukoOwnerInputOrdinals: { [noticeRun]: 12 },
    };
    const ownerJoins = botOwnerJoinOrdinals(windowed);
    expect(ownerJoins[noticeRun]).toBe(12);
    const lines: NukoBotReplyLine[] = [
      { role: "assistant", id: "private", runId: noticeRun, ordinal: 11, text: "Cleaned up." },
      { role: "user", id: "join", runId: noticeRun, ordinal: 12, text: "What happened?" },
      { role: "assistant", id: "reply", runId: noticeRun, ordinal: 13, text: "A restart." },
    ];
    const shown = nukoBotReplies(lines, new Set(["join"]), ownerJoins);
    expect([...shown.last]).toEqual(["reply"]);
    expect([...shown.answered]).toEqual([]);
  });

  it("keeps a private wake's text hidden when its question is answered in a later run", () => {
    const privateRun = RunId.make("run-card-private");
    const answerRun = RunId.make("run-card-answer");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "wake",
        messageId: "wake",
        runId: privateRun,
        ordinal: 9,
        text: "Routine Mail watch",
        createdAt: at(9),
        createdBy: "agent",
        scheduledTaskId: "routine-mail",
      },
      { kind: "work", runId: privateRun, ordinal: 10 },
      {
        kind: "assistant",
        id: "private",
        runId: privateRun,
        ordinal: 11,
        text: "Private routine notes",
        createdAt: at(11),
      },
      {
        kind: "user",
        id: "async-answer:q-later",
        messageId: "async-answer:q-later",
        runId: answerRun,
        ordinal: 15,
        text: "Yes",
        createdAt: at(15),
        createdBy: "user",
      },
      {
        kind: "assistant",
        id: "answer-reply",
        runId: answerRun,
        ordinal: 16,
        text: "Sent it.",
        createdAt: at(16),
        phase: "final_answer",
      },
    ];
    const peer = nukoExtractPeerChat(entries, {
      activeRunId: null,
      knownHumanChatRunIds: new Set([answerRun]),
      knownOwnerInputOrdinals: { [answerRun]: 15 },
    });
    expect([...peer.humanAnsweredReplyIds]).toEqual([]);
    expect([...peer.humanFinalReplyIds]).toEqual(["answer-reply"]);
  });

  it("keeps the server's answer position when the card's delivery message is unloaded", () => {
    const wakeRun = RunId.make("run-private-question");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "async-answer:q1",
        messageId: "async-answer:q1",
        runId: wakeRun,
        ordinal: 3,
        text: "",
        createdAt: at(3),
        createdBy: "user",
      },
      {
        kind: "assistant",
        id: "private",
        runId: wakeRun,
        ordinal: 5,
        text: "Private routine notes",
        createdAt: at(5),
      },
      {
        kind: "user",
        id: "routine-input",
        messageId: "routine-input",
        runId: wakeRun,
        ordinal: 7,
        text: "next",
        createdAt: at(7),
        createdBy: "system",
      },
      {
        kind: "assistant",
        id: "reply",
        runId: wakeRun,
        ordinal: 9,
        text: "Thanks, done.",
        createdAt: at(9),
        phase: "final_answer",
      },
    ];
    const options = {
      activeRunId: null,
      knownHumanChatRunIds: new Set([wakeRun]),
      knownOwnerInputOrdinals: { [wakeRun]: 8 },
    };
    const peer = nukoExtractPeerChat(entries, options);
    expect([...peer.humanAnsweredReplyIds]).not.toContain("private");
    expect([...peer.humanFinalReplyIds]).toEqual(["reply"]);

    const lines: NukoBotReplyLine[] = [
      { role: "user", id: "async-answer:q1", runId: wakeRun, ordinal: 3, text: "" },
      {
        role: "assistant",
        id: "private",
        runId: wakeRun,
        ordinal: 5,
        text: "Private routine notes",
      },
      { role: "user", id: "routine-input", runId: wakeRun, ordinal: 7, text: "next" },
      { role: "assistant", id: "reply", runId: wakeRun, ordinal: 9, text: "Thanks, done." },
    ];
    const shown = nukoBotReplies(lines, new Set(["async-answer:q1"]), { [wakeRun]: 8 });
    expect([...shown.answered]).toEqual([]);
    expect([...shown.last]).toEqual(["reply"]);
  });

  it("does not attribute pre-steer clipped replies to Alex when a run's peer opener is above the window", () => {
    const rClipped = RunId.make("run-clipped-mixed");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "assistant",
        id: "a-clipped-peer",
        runId: rClipped,
        text: "Replied to peer before window.",
        createdAt: at(1),
      },
      {
        kind: "user",
        id: "alex-steer",
        messageId: "alex-steer",
        runId: rClipped,
        text: "Check staging for me",
        createdAt: at(2),
        createdBy: "user",
        inputIntent: "steer",
      },
      {
        kind: "assistant",
        id: "a-for-owner",
        runId: rClipped,
        text: "Staging is green.",
        createdAt: at(3),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      knownHumanChatRunIds: new Set([rClipped]),
    });
    expect(extracted.humanAnsweredReplyIds.has("a-clipped-peer")).toBe(false);
    expect(extracted.humanFinalReplyIds.has("a-clipped-peer")).toBe(false);
    expect(extracted.humanFinalReplyIds.has("a-for-owner")).toBe(true);
  });

  it("extracts named multi-Bot group chats (woken, outbound, and passive) into one group conversation and keeps wrap-up out of main chat", () => {
    const rGroupWake = RunId.make("run-group-wake");
    const rGroupOut = RunId.make("run-group-out");
    const acmeId = ThreadId.make("bot-acme");
    const members = [
      { threadId: nicoId, environmentId: homeEnv, name: "Nico" },
      { threadId: studioId, environmentId: remoteEnv, name: "Acme Web" },
      { threadId: acmeId, environmentId: homeEnv, name: "Acme" },
    ];
    const groupMeta = {
      groupId: "life-chat",
      groupName: "Life chat",
      sender: members[0]!,
      members,
      hop: 0,
      recentSpeakers: [nukoBotGroupMemberKey(nicoId, homeEnv)],
    };

    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "g-in-1",
        messageId: "g-in-1",
        runId: rGroupWake,
        text: "Sunday dinner at 7?",
        createdAt: at(1),
        createdBy: "agent",
        senderThreadId: nicoId,
        nukoBotGroup: groupMeta,
      },
      {
        kind: "group-outbound",
        id: "g-out-1",
        runId: rGroupWake,
        groupId: "life-chat",
        groupName: "Life chat",
        members,
        text: "Count me in!",
        createdAt: at(2),
      },
      // Raw assistant wrap-up after answering into the group must stay out of main chat AND out of the group transcript.
      {
        kind: "assistant",
        id: "a-group-wrap",
        runId: rGroupWake,
        text: "Posted my reply in Life chat.",
        createdAt: at(3),
      },
      // Passive record when Acme replied without re-waking this Bot.
      {
        kind: "group-passive",
        id: "g-passive-1",
        groupId: "life-chat",
        groupName: "Life chat",
        members,
        sender: {
          threadId: studioId,
          environmentId: remoteEnv,
          name: "Acme Web",
          avatar: { shape: "rocket", color: "#528bf8" },
        },
        text: "I will bring dessert.",
        createdAt: at(4),
      },
      // Follow-up post initiated in another run.
      {
        kind: "group-outbound",
        id: "g-out-2",
        runId: rGroupOut,
        groupId: "life-chat",
        groupName: "Life chat",
        members,
        text: "Bringing sparkling water too.",
        createdAt: at(5),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      homeEnvironmentId: homeEnv,
    });

    expect(extracted.peerOnlyRunIds.has(rGroupWake)).toBe(true);
    expect(extracted.entryPeerMessage.has("a-group-wrap")).toBe(false);
    expect(extracted.humanFinalReplyIds.has("a-group-wrap")).toBe(false);
    expect(extracted.conversations).toHaveLength(1);

    const groupConv = extracted.conversations[0]!;
    expect(groupConv.peer).toMatchObject({
      key: nukoBotGroupKey("life-chat"),
      groupId: "life-chat",
      name: "Life chat",
      isBot: true,
    });
    expect(groupConv.peer.members).toHaveLength(3);
    expect(groupConv.messages.map((m) => [m.direction, m.sender?.name ?? "self", m.text])).toEqual([
      ["from-peer", "Nico", "Sunday dinner at 7?"],
      ["to-peer", "self", "Count me in!"],
      ["from-peer", "Acme Web", "I will bring dessert."],
      ["to-peer", "self", "Bringing sparkling water too."],
    ]);

    const gap = createPeerGapBuffer();
    for (const id of ["g-in-1", "g-out-1", "g-passive-1", "g-out-2"]) {
      const msg = extracted.entryPeerMessage.get(id);
      if (msg) gap.add(msg);
    }
    const markers = gap.flush();
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      peer: { key: nukoBotGroupKey("life-chat"), groupId: "life-chat", name: "Life chat" },
      messageCount: 4,
      receivedCount: 2,
      sentCount: 2,
      anchorMessageId: "g-in-1",
    });
  });

  it("keeps the Bot's final reply in main chat when a worker or peer message arrives mid-run before Alex is answered", () => {
    const rHuman = RunId.make("run-1441");
    const workerId = ThreadId.make("mcp:launch:audit-lead");
    const entries: NukoPeerScanEntry[] = [
      {
        kind: "user",
        id: "u-owner",
        messageId: "u-owner",
        runId: rHuman,
        text: "Figure it out - who is it",
        createdAt: at(1),
        createdBy: "user",
        creationSource: "mobile",
      },
      { kind: "work", runId: rHuman },
      {
        kind: "user",
        id: "w-reply",
        messageId: "w-reply",
        runId: rHuman,
        text: "No. No reader signed in.",
        createdAt: at(2),
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: remoteEnv,
          threadId: workerId,
          title: "Acme facts audit",
        },
      },
      {
        kind: "assistant",
        id: "a-owner-final",
        runId: rHuman,
        text: "It's Google Play reviewing the new Android build.",
        createdAt: at(3),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      homeEnvironmentId: homeEnv,
    });
    expect(extracted.peerMessageIds.has("w-reply")).toBe(true);
    expect(extracted.entryPeerMessage.has("a-owner-final")).toBe(false);
    expect(extracted.humanFinalReplyIds.has("a-owner-final")).toBe(true);

    // Once Alex has received send_to_user in the run, a later linked worker steer still moves its reply out of main chat.
    const rSentThenWorker = RunId.make("run-sent-then-worker");
    const afterSent = nukoExtractPeerChat(
      [
        {
          kind: "user",
          id: "u-2",
          messageId: "u-2",
          runId: rSentThenWorker,
          text: "did you get it?",
          createdAt: at(1),
          createdBy: "user",
        },
        { kind: "sent-to-user", runId: rSentThenWorker },
        {
          kind: "user",
          id: "w-2",
          messageId: "w-2",
          runId: rSentThenWorker,
          text: "Reader 13 done.",
          createdAt: at(2),
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: remoteEnv,
            threadId: workerId,
            title: "Acme facts audit",
          },
        },
        {
          kind: "assistant",
          id: "a-worker-2",
          runId: rSentThenWorker,
          text: "Logged reader 13 internally.",
          createdAt: at(3),
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(afterSent.entryPeerMessage.has("a-worker-2")).toBe(true);
    expect(afterSent.humanFinalReplyIds.has("a-worker-2")).toBe(false);

    // A peer Bot steering before Alex is answered still takes reply ownership (matching OpenWorkService).
    const rPeerTakeover = RunId.make("run-peer-takeover");
    const peerTakeover = nukoExtractPeerChat(
      [
        {
          kind: "user",
          id: "u-peer-takeover",
          messageId: "u-peer-takeover",
          runId: rPeerTakeover,
          text: "How did the login fix go?",
          createdAt: at(1),
          createdBy: "user",
        },
        {
          kind: "user",
          id: "p-takeover",
          messageId: "p-takeover",
          runId: rPeerTakeover,
          text: "Peer question",
          createdAt: at(2),
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: studioId,
        },
        {
          kind: "assistant",
          id: "a-peer-takeover",
          runId: rPeerTakeover,
          text: "Private peer answer.",
          createdAt: at(3),
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(peerTakeover.entryPeerMessage.has("a-peer-takeover")).toBe(true);
    expect(peerTakeover.humanFinalReplyIds.has("a-peer-takeover")).toBe(false);

    // After a peer Bot takes over, a subsequent linked worker steer switches peer ownership to the worker.
    const rPeerThenWorker = RunId.make("run-peer-then-worker");
    const peerThenWorker = nukoExtractPeerChat(
      [
        {
          kind: "user",
          id: "u-ptw",
          messageId: "u-ptw",
          runId: rPeerThenWorker,
          text: "Check status",
          createdAt: at(1),
          createdBy: "user",
        },
        {
          kind: "user",
          id: "p-ptw",
          messageId: "p-ptw",
          runId: rPeerThenWorker,
          text: "Peer question",
          createdAt: at(2),
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: studioId,
        },
        {
          kind: "user",
          id: "w-ptw",
          messageId: "w-ptw",
          runId: rPeerThenWorker,
          text: "Worker note",
          createdAt: at(3),
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: remoteEnv,
            threadId: workerId,
            title: "Acme facts audit",
          },
        },
        {
          kind: "assistant",
          id: "a-ptw",
          runId: rPeerThenWorker,
          text: "Worker reply.",
          createdAt: at(4),
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(peerThenWorker.entryPeerMessage.get("a-ptw")?.peer.key).toBe(`${remoteEnv}:${workerId}`);

    // Once a provider-labelled final_answer ran for Alex, trailing work before a linked worker steer still hands off.
    const rFinalThenWork = RunId.make("run-final-then-work");
    const afterFinal = nukoExtractPeerChat(
      [
        {
          kind: "user",
          id: "u-3",
          messageId: "u-3",
          runId: rFinalThenWork,
          text: "Status?",
          createdAt: at(1),
          createdBy: "user",
        },
        {
          kind: "assistant",
          id: "a-final",
          runId: rFinalThenWork,
          text: "All green.",
          createdAt: at(2),
          phase: "final_answer",
        },
        { kind: "work", runId: rFinalThenWork },
        {
          kind: "user",
          id: "w-3",
          messageId: "w-3",
          runId: rFinalThenWork,
          text: "Worker ping",
          createdAt: at(3),
          createdBy: "agent",
          creationSource: "mcp",
          linkedSender: {
            environmentId: remoteEnv,
            threadId: workerId,
            title: "Acme facts audit",
          },
        },
        {
          kind: "assistant",
          id: "a-peer-3",
          runId: rFinalThenWork,
          text: "Worker wrap-up.",
          createdAt: at(4),
          phase: "final_answer",
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(afterFinal.humanAnsweredReplyIds.has("a-final")).toBe(true);
    expect(afterFinal.entryPeerMessage.has("a-peer-3")).toBe(true);
    expect(afterFinal.humanFinalReplyIds.has("a-peer-3")).toBe(false);

    // Without a peer steer, a pre-hook final_answer followed by work stays suppressed when a later reply finishes the run.
    const rStopHook = RunId.make("run-stop-hook");
    const stopHook = nukoExtractPeerChat(
      [
        {
          kind: "user",
          id: "u-hook",
          messageId: "u-hook",
          runId: rStopHook,
          text: "Check status",
          createdAt: at(1),
          createdBy: "user",
        },
        {
          kind: "assistant",
          id: "a-pre-hook",
          runId: rStopHook,
          text: "Initial check.",
          createdAt: at(2),
          phase: "final_answer",
        },
        { kind: "work", runId: rStopHook },
        {
          kind: "assistant",
          id: "a-post-hook",
          runId: rStopHook,
          text: "Final verified answer.",
          createdAt: at(3),
          phase: "final_answer",
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(stopHook.humanAnsweredReplyIds.has("a-pre-hook")).toBe(false);
    expect(stopHook.humanFinalReplyIds.has("a-post-hook")).toBe(true);
  });
});
