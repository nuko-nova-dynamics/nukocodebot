import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  botChatRunIds,
  botFinalAnswerOnlyRunIds,
  nukoPrivateUntilJoined,
  isBotChatMessage,
  isBotPeerMessage,
  botShownTextIds,
} from "@t3tools/contracts/bots";
import { nukoBotGroupKey, nukoBotGroupMemberKey } from "@t3tools/contracts/nuko/botGroupChat";
import type { NukoShows } from "@t3tools/contracts/nuko/botTurnNote";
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

describe("botShownTextIds", () => {
  const turns = { activeRunId: null, chatRunIds: new Set(["open"]) };
  const text = (id: string, nukoShows?: NukoShows, runId = "open", words = id) => ({
    id,
    runId,
    text: words,
    nukoShows,
  });
  const shown = (texts: ReadonlyArray<ReturnType<typeof text>>, active: string | null = null) => [
    ...botShownTextIds(texts, { ...turns, activeRunId: active }),
  ];

  it("shows what the server decided to show, and nothing it kept or wrote for another Bot", () => {
    expect(
      shown([text("note"), text("hall", "answer"), text("half", "also"), text("own", "kept")]),
    ).toEqual(["hall", "half"]);
    expect(shown([text("for a Bot", "bot", "private")])).toEqual([]);
  });

  it("shows an undecided turn's last text once it ended, as an older server leaves it", () => {
    expect(shown([text("note"), text("hall")])).toEqual(["hall"]);
    expect(shown([text("note"), text("hall")], "open")).toEqual([]);
    expect(shown([text("hall"), text("done", undefined, "open", "FLUSHED")])).toEqual(["hall"]);
    expect(shown([text("note", undefined, "private")])).toEqual([]);
  });

  it("keeps showing an answer of a turn that still runs, and waits for the next one", () => {
    expect(shown([text("hall", "answer"), text("price")], "open")).toEqual(["hall"]);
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
    const relay = nukoExtractPeerChat([incoming, { ...final, nukoShows: "answer" }], {
      activeRunId: null,
    });
    expect([...relay.entryPeerMessage.keys()]).toEqual(["peer"]);
    expect([...relay.shownReplyIds]).toEqual(["answer"]);
    const ordinary = nukoExtractPeerChat([incoming, { ...final, nukoShows: "bot" }], {
      activeRunId: null,
    });
    expect([...ordinary.entryPeerMessage.keys()]).toEqual(["peer", "answer"]);
    expect([...ordinary.shownReplyIds]).toEqual([]);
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
        nukoShows: "bot",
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
        nukoShows: "bot",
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

  it("guesses no private text when the server decided nothing", () => {
    const run = RunId.make("run-undecided");
    const user = (id: string, createdBy: string) =>
      ({
        kind: "user",
        id,
        messageId: id,
        runId: run,
        text: id,
        createdAt: at(1),
        createdBy,
      }) as const;
    const wake = { ...user("wake", "agent"), creationSource: "server" };
    const text = (id: string, phase?: string) =>
      ({ kind: "assistant", id, runId: run, text: id, createdAt: at(1), phase }) as const;
    const shown = (
      entries: ReadonlyArray<NukoPeerScanEntry>,
      marks: ReadonlyArray<string> = [],
    ) => [
      ...nukoExtractPeerChat(entries, {
        activeRunId: null,
        knownHumanChatRunIds: new Set([run]),
        finalAnswerOnlyRunIds: new Set(marks),
      }).shownReplyIds,
    ];
    const joins = user("joins", "user");
    expect(shown([wake, text("note"), joins])).toEqual([]);
    expect(shown([wake, text("note"), joins, text("answer")])).toEqual(["answer"]);
    expect(shown([joins, text("answer"), user("thanks", "user")])).toEqual(["answer"]);
    expect(shown([wake, text("note")], [run, nukoPrivateUntilJoined(run)])).toEqual([]);
    expect(shown([wake, text("answer")])).toEqual(["answer"]);
    expect(shown([joins, text("answer"), text("tidying", "commentary")])).toEqual(["answer"]);
    expect(shown([joins, text("tidying", "commentary")])).toEqual([]);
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
        nukoShows: "bot",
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
        nukoShows: "answer",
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
        nukoShows: "bot",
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
        nukoShows: "answer",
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
        nukoShows: "answer",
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
    expect(extracted.shownReplyIds.has("a-owner-1")).toBe(true);
    expect(extracted.shownReplyIds.has("a-owner-2")).toBe(true);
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
        nukoShows: "answer",
        runId: rResumed,
        text: "Proxy is back up.",
        createdAt: at(2),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      knownHumanChatRunIds: liveChatRunIds,
    });
    expect(extracted.shownReplyIds.has("a-resumed-final")).toBe(true);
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
      },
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
        nukoShows: "kept",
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
        nukoShows: "answer",
        runId: rClipped,
        text: "Staging is green.",
        createdAt: at(3),
      },
    ];

    const extracted = nukoExtractPeerChat(entries, {
      activeRunId: null,
      knownHumanChatRunIds: new Set([rClipped]),
    });
    expect(extracted.shownReplyIds.has("a-clipped-peer")).toBe(false);
    expect(extracted.shownReplyIds.has("a-for-owner")).toBe(true);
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
        nukoShows: "kept",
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
    expect(extracted.shownReplyIds.has("a-group-wrap")).toBe(false);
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
        nukoShows: "answer",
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
    expect(extracted.shownReplyIds.has("a-owner-final")).toBe(true);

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
          nukoShows: "answer",
          runId: rSentThenWorker,
          text: "Logged reader 13 internally.",
          createdAt: at(3),
        },
      ],
      { activeRunId: null, homeEnvironmentId: homeEnv },
    );
    expect(afterSent.entryPeerMessage.has("a-worker-2")).toBe(false);
    expect(afterSent.shownReplyIds.has("a-worker-2")).toBe(true);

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
    expect(peerTakeover.shownReplyIds.has("a-peer-takeover")).toBe(true);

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
    expect(peerThenWorker.shownReplyIds.has("a-ptw")).toBe(true);
  });
});
