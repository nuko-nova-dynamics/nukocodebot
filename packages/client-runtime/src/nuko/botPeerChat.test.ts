import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  botChatRunIds,
  botFinalAnswerOnlyRunIds,
  nukoPrivateUntilJoined,
  isBotChatMessage,
  isBotPeerMessage,
} from "@t3tools/contracts/bots";
import { nukoBotGroupKey, nukoBotGroupMemberKey } from "@t3tools/contracts/nuko/botGroupChat";
import { describe, expect, it } from "vite-plus/test";

import {
  createPeerGapBuffer,
  nukoExtractPeerChat,
  nukoOutboundHandoffText,
  nukoPeerKey,
  nukoStripBotAnswerPrefix,
  type NukoPeerScanEntry,
} from "./botPeerChat.ts";

const at = (minute: number) => `2026-12-08T12:${String(minute).padStart(2, "0")}:00.000Z`;
const homeEnv = EnvironmentId.make("env-home");
const remoteEnv = EnvironmentId.make("env-laptop");
const nicoId = ThreadId.make("bot-nico");
const studioId = ThreadId.make("bot-studio");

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

  it("shows the final reply of a live restart-continued human chat run the server marked as shown, without pre-seeded nukoChatRunIds", () => {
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
      runs: [
        { id: rOriginal, nukoVisibility: "owner" },
        { id: rResumed, nukoVisibility: "owner" },
      ],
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

  it("takes the chat's runs from the server's mark, and older ones from its list or a chat message", () => {
    const message = (runId: string, createdBy: string) => ({ role: "user", runId, createdBy });
    const projection = {
      messages: [message("old-asked", "user"), message("private", "agent")],
      runs: [
        { id: "shown", nukoVisibility: "owner" as const },
        { id: "answer-only", nukoVisibility: "owner_final_only" as const },
        { id: "joined", nukoVisibility: "owner" as const, nukoOwnerJoinedItemId: "item" },
        { id: "private", nukoVisibility: "private" as const },
        { id: "old-asked" },
        { id: "old-listed" },
        { id: "old-private" },
      ],
      nukoChatRunIds: ["old-listed"],
    };
    expect([...botChatRunIds(projection)].toSorted()).toEqual([
      "answer-only",
      "joined",
      "old-asked",
      "old-listed",
      "shown",
    ]);
    expect([...botFinalAnswerOnlyRunIds(projection)]).toEqual([
      "answer-only",
      "joined",
      nukoPrivateUntilJoined("joined"),
    ]);
  });

  describe("a wake that reports the owner's work together with a private turn's", () => {
    const rOwner = RunId.make("run-owner-eval");
    const rWake = RunId.make("run-mixed-wake");
    const rRetry = RunId.make("run-mixed-wake-retry");
    const projection = {
      messages: [
        { id: "owner-ask", role: "user", runId: rOwner, createdBy: "user" },
        {
          id: "wake",
          role: "user",
          runId: rWake,
          createdBy: "agent",
          creationSource: "server",
        },
        { id: "retry-start", role: "user", runId: rRetry, createdBy: "agent" },
      ],
      runs: [
        { id: rOwner, nukoVisibility: "owner" as const },
        { id: rWake, nukoVisibility: "owner_final_only" as const },
        { id: rRetry, nukoVisibility: "owner_final_only" as const },
      ],
    };
    const chatRuns = botChatRunIds(projection);
    const finalAnswerOnlyRuns = botFinalAnswerOnlyRunIds(projection);
    const wakeStart: NukoPeerScanEntry = {
      kind: "user",
      id: "wake",
      messageId: "wake",
      runId: rWake,
      text: "Commands finished",
      createdAt: at(1),
      createdBy: "agent",
      creationSource: "server",
    };
    const reply = (
      id: string,
      minute: number,
      text: string,
      phase?: "commentary" | "final_answer",
      runId: string = rWake,
    ): NukoPeerScanEntry => ({
      kind: "assistant",
      id,
      runId,
      text,
      createdAt: at(minute),
      ...(phase === undefined ? {} : { phase }),
    });
    const shown = (entries: NukoPeerScanEntry[]) =>
      nukoExtractPeerChat([wakeStart, ...entries], {
        activeRunId: null,
        knownHumanChatRunIds: chatRuns,
        finalAnswerOnlyRunIds: finalAnswerOnlyRuns,
      }).humanFinalReplyIds;

    it("#178 shows only its final answer, never the progress text around it", () => {
      expect(chatRuns.has(rWake)).toBe(true);
      expect(
        shown([
          reply("checking", 2, "Checking the mail routine's inbox first.", "commentary"),
          { kind: "work", runId: rWake },
          reply("answer", 3, "Stay on Opus 5.5.", "final_answer"),
          reply("noting", 4, "Saving a note about the mail.", "commentary"),
        ]),
      ).toEqual(new Set(["answer"]));
      expect(
        shown([
          reply("checking", 2, "Checking the mail routine's inbox first."),
          { kind: "work", runId: rWake },
          reply("answer", 3, "Stay on Opus 5.5."),
        ]),
      ).toEqual(new Set(["answer"]));
    });

    it("#178 keeps the chat run set to real run ids and hands the restricted runs over apart", () => {
      expect([...chatRuns].toSorted()).toEqual([rOwner, rWake, rRetry].toSorted());
      expect([...finalAnswerOnlyRuns].toSorted()).toEqual([rWake, rRetry].toSorted());
    });

    it("#178 a usage-limit retry of the wake still shows only its final answer", () => {
      const retryStart: NukoPeerScanEntry = {
        kind: "user",
        id: "retry-start",
        messageId: "retry-start",
        runId: rRetry,
        text: "Continue.",
        createdAt: at(5),
        createdBy: "agent",
      };
      expect(
        shown([
          retryStart,
          reply("retry-answer", 6, "Stay on Opus 5.5.", "final_answer", rRetry),
          reply("retry-noting", 7, "Saving a note about the mail.", "commentary", rRetry),
        ]),
      ).toEqual(new Set(["retry-answer"]));
      expect(
        shown([
          retryStart,
          reply("retry-checking", 6, "Reading the mail routine's notes.", undefined, rRetry),
          { kind: "work", runId: rRetry },
        ]),
      ).toEqual(new Set());
    });

    it("#184 keeps the final answer when the owner joins after it and nothing replaces it", () => {
      const join = (id: string, minute: number): NukoPeerScanEntry => ({
        kind: "user",
        id,
        messageId: id,
        runId: rWake,
        text: "Also compare the fees",
        createdAt: at(minute),
        createdBy: "user",
      });
      for (const phase of ["commentary", undefined] as const) {
        const before = [
          reply("checking", 2, "Checking the mail routine's inbox first.", phase),
          { kind: "work", runId: rWake } as const,
          reply("answer", 3, "Stay on Opus 5.5.", phase && "final_answer"),
        ];
        expect(shown([...before, join("owner-join", 4)])).toEqual(new Set(["answer"]));
        expect(
          shown([
            ...before,
            join("owner-join", 4),
            reply("fees", 5, "The fees match.", phase && "final_answer"),
          ]),
        ).toEqual(new Set(["fees"]));
        expect(
          shown([
            ...before,
            join("owner-join", 4),
            reply("fees", 5, "The fees match.", phase && "final_answer"),
            join("owner-join-2", 6),
          ]),
        ).toEqual(new Set(["fees"]));
        const peer: NukoPeerScanEntry = {
          kind: "user",
          id: "peer",
          messageId: "peer",
          runId: rWake,
          text: "Ana took this over",
          createdAt: at(4),
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: studioId,
        };
        expect(shown([...before, peer, join("owner-join", 5)])).toEqual(new Set(["answer"]));
        expect(
          shown([
            ...before,
            join("owner-join", 4),
            { ...peer, createdAt: at(5) },
            join("owner-join-2", 6),
          ]),
        ).toEqual(new Set(["answer"]));
      }
    });

    it("#55 hides all a private turn wrote before the owner joined it, also its last text", () => {
      const recorded = {
        messages: [],
        runs: [{ id: rWake, nukoVisibility: "owner" as const, nukoOwnerJoinedItemId: "join" }],
      };
      const onlyInItsMessages = {
        messages: [{ id: "join", role: "user", runId: rWake, createdBy: "user" }],
        runs: [{ id: rWake, nukoVisibility: "private" as const }],
      };
      const fromStudio: NukoPeerScanEntry = {
        ...wakeStart,
        creationSource: "mcp",
        senderThreadId: studioId,
      };
      const shownIn = (
        joined: Parameters<typeof botChatRunIds>[0],
        start: NukoPeerScanEntry,
        entries: NukoPeerScanEntry[],
      ) => {
        const peer = nukoExtractPeerChat([start, ...entries], {
          activeRunId: null,
          knownHumanChatRunIds: botChatRunIds(joined),
          finalAnswerOnlyRunIds: botFinalAnswerOnlyRunIds(joined),
        });
        return new Set([...peer.humanFinalReplyIds, ...peer.humanAnsweredReplyIds]);
      };
      const ownerJoin: NukoPeerScanEntry = {
        kind: "user",
        id: "join",
        messageId: "join",
        runId: rWake,
        text: "Any news?",
        createdAt: at(4),
        createdBy: "user",
      };
      for (const phase of ["final_answer", undefined] as const) {
        const before = reply("private", 3, "The card was declined again.", phase);
        const after = reply("after", 5, "All is paid.", phase);
        for (const joined of [recorded, onlyInItsMessages])
          for (const start of [wakeStart, fromStudio]) {
            expect(shownIn(joined, start, [before, ownerJoin])).toEqual(new Set());
            expect(shownIn(joined, start, [before, ownerJoin, after])).toEqual(new Set(["after"]));
          }
      }
    });

    it("keeps the answer it gave before the owner joined when only a note and a sent message follow", () => {
      expect(
        shown([
          reply("answer", 2, "Stay on Opus 5.5.", "final_answer"),
          {
            kind: "user",
            id: "join",
            messageId: "join",
            runId: rWake,
            text: "And the fees?",
            createdAt: at(3),
            createdBy: "user",
          },
          reply("note", 4, "Checking the fees.", "commentary"),
          { kind: "sent-to-user", runId: rWake, text: "The fees match.", listOnly: false },
        ]),
      ).toEqual(new Set(["answer"]));
    });

    it("#178 shows nothing when it ends without a final answer", () => {
      expect(
        shown([
          reply("checking", 2, "Checking the mail routine's inbox first.", "commentary"),
          { kind: "work", runId: rWake },
          reply("still", 3, "Still waiting on the mail check.", "commentary"),
        ]),
      ).toEqual(new Set());
      expect(
        shown([
          reply("checking", 2, "Checking the mail routine's inbox first."),
          { kind: "work", runId: rWake },
        ]),
      ).toEqual(new Set());
    });
  });

  describe("which text of the owner's turn is the reply", () => {
    const run = RunId.make("run-owner-asked");
    const ask: NukoPeerScanEntry = {
      kind: "user",
      id: "ask",
      messageId: "ask",
      runId: run,
      text: "What did the landlord say?",
      createdAt: at(1),
      createdBy: "user",
    };
    const says = (
      id: string,
      phase?: "commentary" | "final_answer",
      text = id,
    ): NukoPeerScanEntry => ({
      kind: "assistant",
      id,
      runId: run,
      text,
      createdAt: at(2),
      ...(phase === undefined ? {} : { phase }),
    });
    const tool: NukoPeerScanEntry = { kind: "work", runId: run };
    const sent = (text: string, listOnly = false): NukoPeerScanEntry => ({
      kind: "sent-to-user",
      runId: run,
      text,
      listOnly,
    });
    const steer: NukoPeerScanEntry = { ...ask, id: "steer", messageId: "steer" };
    const shown = (...entries: NukoPeerScanEntry[]) => {
      const peer = nukoExtractPeerChat([ask, ...entries], { activeRunId: null });
      return [...peer.humanAnsweredReplyIds, ...peer.humanFinalReplyIds];
    };

    it("keeps the final answer when a progress note follows it", () => {
      expect(shown(says("answer", "final_answer"), says("note", "commentary"), tool)).toEqual([
        "answer",
      ]);
    });

    it("shows what follows the owner's next message, also a note", () => {
      const note = says("progress", "commentary");
      expect(shown(says("answer", "final_answer"), note, tool, steer, says("next"))).toEqual([
        "answer",
        "next",
      ]);
      expect(shown(says("answer", "final_answer"), steer, says("note", "commentary"))).toEqual([
        "answer",
        "note",
      ]);
    });

    it("leaves out a closing text that repeats a sent message, and the note before it", () => {
      const result = "He accepts 1,200 a month.";
      expect(
        shown(
          says("note", "commentary"),
          sent(result),
          says("closing", "final_answer", `${result}\n`),
        ),
      ).toEqual([]);
      expect(shown(sent(result), says("more", "final_answer", "I noted the date too."))).toEqual([
        "more",
      ]);
      const corrected = says("corrected", "final_answer", "for x in y:\n  a()\nb()");
      expect(shown(sent("for x in y:\n  a()\n  b()"), corrected)).toEqual(["corrected"]);
    });

    it("does not hold a message sent before the owner's next question against its answer", () => {
      expect(shown(sent("Yes."), steer, says("answer", "final_answer", "Yes."))).toEqual([
        "answer",
      ]);
      expect(shown(sent("Yes."), steer, says("last"), tool)).toEqual(["last"]);
    });

    it("shows a sent message once and keeps the answer after another Bot's relayed reply", () => {
      const relay: NukoPeerScanEntry = {
        ...ask,
        id: "relay",
        messageId: "nuko-bot-reply:owner:1:studio",
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: nicoId,
      };
      const closing = says("closing", "final_answer", "Yes.");
      expect(shown(sent("Yes."), relay, closing)).toEqual([]);
      expect(shown(sent("Yes."), relay, says("note", "commentary"), tool, closing)).toEqual([]);
      expect(shown(sent("Yes."), relay, says("answer"), tool, closing)).toEqual(["answer"]);
    });

    it("shows the full answer too when only a note was saved before a shorter closing line", () => {
      const note: NukoPeerScanEntry = { ...tool, bookkeeping: true };
      const answer = says("answer", "commentary", "The plumber comes on Tuesday at 9.");
      const closing = says("closing", "final_answer", "Saved that.");
      const longer = says(
        "longer",
        "final_answer",
        "The plumber comes on Tuesday at 9, for the sink.",
      );
      expect(shown(answer, note, closing)).toEqual(["answer", "closing"]);
      expect(shown(answer, note, tool, closing)).toEqual(["closing"]);
      expect(shown(answer, note, says("next"), tool, closing)).toEqual(["closing"]);
      expect(shown(answer, note, closing, steer, says("later"))).toEqual([
        "closing",
        "answer",
        "later",
      ]);
      const first = says("first", "final_answer");
      expect(shown(first, answer, note, says("done"))).toEqual(["first"]);
      expect(shown(answer, note, longer)).toEqual(["longer"]);
    });

    it("does not count a finding it only listed as sent", () => {
      const finding = sent("The disk is 81% full.", true);
      const answer = says("answer", "commentary", "The plumber comes on Tuesday at 9.");
      expect(shown(answer, finding)).toEqual(["answer"]);
      expect(shown(answer, finding, says("closing", "final_answer", "Listed that."))).toEqual([
        "answer",
        "closing",
      ]);
    });

    it("shows a turn's last text when it gave no final answer and sent nothing", () => {
      expect(shown(says("only", "commentary"), tool)).toEqual(["only"]);
    });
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
        { kind: "sent-to-user", runId: rSentThenWorker, text: "Sent.", listOnly: false },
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
    expect(afterSent.entryPeerMessage.has("a-worker-2")).toBe(false);
    expect(afterSent.humanFinalReplyIds.has("a-worker-2")).toBe(true);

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
          text: "The login fix is out.",
          createdAt: at(3),
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(peerTakeover.entryPeerMessage.has("p-takeover")).toBe(true);
    expect(peerTakeover.entryPeerMessage.has("a-peer-takeover")).toBe(false);
    expect(peerTakeover.humanFinalReplyIds.has("a-peer-takeover")).toBe(true);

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
          text: "All checked.",
          createdAt: at(4),
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(peerThenWorker.humanFinalReplyIds.has("a-ptw")).toBe(true);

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
          text: "Reader 13 is in too.",
          createdAt: at(4),
          phase: "final_answer",
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(afterFinal.humanAnsweredReplyIds.has("a-final")).toBe(true);
    expect(afterFinal.humanFinalReplyIds.has("a-peer-3")).toBe(true);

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
