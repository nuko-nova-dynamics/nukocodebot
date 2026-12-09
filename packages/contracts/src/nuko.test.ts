import { describe, expect, it } from "@effect/vitest";

import {
  botSystemMessageKind,
  isBotChatMessage,
  isBotPeerMessage,
  isBotSystemMessage,
} from "./bots.ts";
import {
  applyNukoBotChainUpdate,
  nukoBotLatestLine,
  nukoBotMessagePreview,
  nukoBotTree,
  nukoChief,
  nukoDirectReports,
  nukoIsBot,
  nukoReportsTo,
} from "./nuko.ts";

const bot = (id: string, botConfig: { reportsTo?: string; chief?: true } = {}) => ({
  id,
  botConfig,
  lineage: { parentThreadId: null as string | null },
});

describe("Nuko reporting chain & identity", () => {
  it("resolves managers with chief fallback, builds trees, and tolerates cycles", () => {
    const chief = bot("nico", { chief: true });
    const loose = bot("ada");
    expect(nukoReportsTo(loose, [chief, loose])?.id).toBe("nico");
    expect(nukoReportsTo(chief, [chief, loose])).toBeUndefined();
    expect(nukoReportsTo(loose, [loose, bot("bea")])).toBeUndefined();
    expect(
      nukoReportsTo(bot("ada", { reportsTo: "archived" }), [
        chief,
        bot("ada", { reportsTo: "archived" }),
      ])?.id,
    ).toBe("nico");

    const treeBots = [
      bot("ada", { reportsTo: "nico" }),
      chief,
      bot("bea", { reportsTo: "ada" }),
      bot("cal"),
    ];
    expect(nukoBotTree(treeBots).map(({ bot: b, depth }) => [b.id, depth])).toEqual([
      ["nico", 0],
      ["ada", 1],
      ["bea", 2],
      ["cal", 1],
    ]);
    expect(nukoDirectReports(chief, treeBots).map((e) => e.id)).toEqual(["ada", "cal"]);

    const cycle = [bot("ada", { reportsTo: "bea" }), bot("bea", { reportsTo: "ada" })];
    expect(nukoBotTree(cycle).map(({ bot: b }) => b.id)).toEqual(["ada", "bea"]);
  });

  it("identifies root Bots, optional standbys, and the real chief over inherited children", () => {
    const root = { ...bot("chief", { chief: true }), createdAt: "2026-11-29" };
    const child = { ...root, id: "child", lineage: { parentThreadId: root.id } };
    const standby = {
      ...root,
      botConfig: { ...root.botConfig, standbyOf: { botThreadId: root.id } },
    };
    expect([
      nukoIsBot(root),
      nukoIsBot({ ...root, botConfig: null }),
      nukoIsBot(child, true),
      nukoIsBot(standby),
      nukoIsBot(standby, true),
    ]).toEqual([true, false, false, false, true]);
    expect(nukoChief([{ ...child, createdAt: "2026-11-28" }, root])).toBe(root);
    expect(nukoChief([root, { ...child, createdAt: "2026-11-30" }])).toBe(root);
    expect(nukoChief([child])).toBeUndefined();
  });

  it("strips markdown/links, truncates at words without splitting emojis, and returns null for blank", () => {
    expect(
      nukoBotMessagePreview(
        "Here is [Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)) and ![a chart](https://x.example/c.png).",
      ),
    ).toBe("Here is Mercury and a chart.");
    const preview = nukoBotMessagePreview(`## Status\n\n**All good.** ${"word ".repeat(60)}`);
    expect(preview?.startsWith("Status All good. word")).toBe(true);
    expect(preview?.endsWith("word…")).toBe(true);
    expect(preview!.length).toBeLessThanOrEqual(140);
    expect(nukoBotMessagePreview("  \n")).toBeNull();
    expect(nukoBotMessagePreview(`${"a".repeat(138)}😀!`)).toBe(`${"a".repeat(138)}…`);
  });

  it("shows the chat line, falls back to the stamped message, and keeps the newer line", () => {
    const messaged = { messagedAt: "2026-12-06T03:58:00.000Z", messagePreview: "v7 is up" };
    const steer = { at: "2026-12-06T03:54:00.000Z", text: "ehhh sooo", byUser: true } as const;
    // The stamp is the run's end, so it never outranks the line's own time.
    expect(nukoBotLatestLine({ ...messaged, chatLine: steer })).toEqual({
      at: steer.at,
      text: "ehhh sooo",
      byUser: true,
    });
    expect(nukoBotLatestLine(messaged)).toEqual({
      at: messaged.messagedAt,
      text: "v7 is up",
      byUser: false,
    });
    expect(nukoBotLatestLine({})).toBeUndefined();
    const older = { at: "2026-12-06T03:50:00.000Z", text: "No. It's profitable." };
    expect(applyNukoBotChainUpdate({ chatLine: steer }, { chatLine: older }).chatLine).toEqual(
      steer,
    );
    expect(applyNukoBotChainUpdate({ chatLine: older }, { chatLine: steer }).chatLine).toEqual(
      steer,
    );
    // Conditional repair replaces an older timestamp only when the precondition still matches.
    expect(
      applyNukoBotChainUpdate(
        { chatLine: steer },
        { chatLine: older, replaceChatLineIfAt: steer.at },
      ).chatLine,
    ).toEqual(older);
    expect(
      applyNukoBotChainUpdate(
        { chatLine: steer },
        { chatLine: older, replaceChatLineIfAt: "2026-12-06T03:51:00.000Z" },
      ).chatLine,
    ).toEqual(steer);
    expect(
      applyNukoBotChainUpdate(
        { messagedAt: messaged.messagedAt, messagePreview: "peer leak" },
        { messagePreview: "clean reply", replaceMessagePreviewIfAt: messaged.messagedAt },
      ).messagePreview,
    ).toBe("clean reply");
    expect(
      applyNukoBotChainUpdate(
        { messagedAt: "2026-12-06T04:00:00.000Z", messagePreview: "new live reply" },
        { messagePreview: "clean reply", replaceMessagePreviewIfAt: messaged.messagedAt },
      ).messagePreview,
    ).toBe("new live reply");
  });

  it("expands assistant citation links to their comment or quoted text instead of 'Assistant quote'", () => {
    const withComment =
      "[Assistant quote](t3-citation://v1/env/thread/msg?text=Stripe+requires+onboarding&start=0&end=24&prefix=&suffix=&comment=they+need+bank+account+odnt+them%3F)";
    const quoteOnly =
      "[Assistant quote](t3-citation://v1/env/thread/msg?text=Domain+registered+in+JJ%27s+name&start=0&end=30&prefix=&suffix=)";
    expect(nukoBotMessagePreview(`${withComment} ${quoteOnly}`)).toBe(
      "they need bank account odnt them? Domain registered in JJ's name",
    );
    expect(nukoBotMessagePreview(quoteOnly)).toBe("Domain registered in JJ's name");
    expect(nukoBotMessagePreview(`${withComment} please check`)).toBe(
      "they need bank account odnt them? please check",
    );
    expect(nukoBotMessagePreview(`\`\`\`\n${withComment}\n\`\`\`\nactual message`)).toBe(
      "actual message",
    );
    const quotedCodeFence =
      "[Assistant quote](t3-citation://v1/env/thread/msg?text=Look+at+this%3A%0A%60%60%60ts%0Aconst+secret+%3D+1%3B%0A%60%60%60%0Aand+confirm&start=0&end=46&prefix=&suffix=)";
    expect(nukoBotMessagePreview(quotedCodeFence)).toBe("Look at this: and confirm");
    const quotedTildeFence =
      "[Assistant quote](t3-citation://v1/env/thread/msg?text=Before%0A~~~sh%0Aecho+hi%0A~~~%0AAfter&start=0&end=28&prefix=&suffix=)";
    expect(nukoBotMessagePreview(quotedTildeFence)).toBe("Before After");
    expect(nukoBotMessagePreview("````md\n```sh\necho hi\n```\n````\nDeployment succeeded")).toBe(
      "Deployment succeeded",
    );
    expect(nukoBotMessagePreview("````\n````\nDeployment succeeded")).toBe("Deployment succeeded");
    // Unvalidated citation links missing required selector params are not expanded.
    expect(
      nukoBotMessagePreview("[Assistant quote](t3-citation://v1/env/thread/msg?text=forged)"),
    ).toBe("Assistant quote");
  });

  it("treats named Bot group messages as peer messages rather than human chat messages", () => {
    const groupMsg = {
      id: "m-group",
      createdBy: "user",
      nukoBotGroup: { groupId: "life-chat" },
    };
    expect(isBotPeerMessage(groupMsg)).toBe(true);
    expect(isBotChatMessage(groupMsg)).toBe(false);
  });

  it("classifies Nuko housekeeping user messages by metadata and keeps human/peer/routine messages out", () => {
    expect(
      botSystemMessageKind({
        id: "pre-compact-flush:bot-1:run-1",
        createdBy: "agent",
        creationSource: "server",
      }),
    ).toBe("pre-compact-flush");
    expect(
      botSystemMessageKind({
        id: "idle-compact:bot-1:run-1",
        createdBy: "agent",
        creationSource: "server",
        idleCompaction: "beforeCacheExpires",
      }),
    ).toBe("idle-compact");
    expect(
      botSystemMessageKind({
        id: "msg-on-return",
        createdBy: "user",
        creationSource: "web",
        idleCompaction: "onReturn",
      }),
    ).toBe("idle-compact");
    expect(
      isBotChatMessage({
        id: "msg-on-return",
        createdBy: "user",
        creationSource: "web",
        idleCompaction: "onReturn",
      }),
    ).toBe(false);
    expect(
      botSystemMessageKind({
        id: "limit-resume:bot-1:run-1:req-1",
        createdBy: "agent",
        creationSource: "server",
      }),
    ).toBe("limit-resume");
    expect(
      botSystemMessageKind({
        id: "nuko-backup:run-1",
        createdBy: "system",
        creationSource: "server",
      }),
    ).toBe("backup-continuation");
    // A human backup continuation keeps its turn in chat so the Bot's reply remains visible.
    expect(
      isBotSystemMessage({
        id: "nuko-backup:run-2",
        createdBy: "user",
        creationSource: "server",
      }),
    ).toBe(false);
    expect(
      isBotChatMessage({
        id: "nuko-backup:run-2",
        createdBy: "user",
        creationSource: "server",
      }),
    ).toBe(true);
    expect(
      botSystemMessageKind({
        id: "msg-sys",
        createdBy: "system",
        creationSource: "server",
      }),
    ).toBe("system-message");
    expect(
      botSystemMessageKind({
        id: "msg-delegated",
        createdBy: "agent",
        creationSource: "server",
      }),
    ).toBe("system-message");

    // Human messages, card answers, peer replies, routines, and thread moves stay non-system.
    expect(isBotSystemMessage({ id: "m-human", createdBy: "user", creationSource: "web" })).toBe(
      false,
    );
    expect(
      isBotSystemMessage({
        id: "async-answer:req-1",
        createdBy: "user",
        creationSource: "server",
      }),
    ).toBe(false);
    expect(
      isBotSystemMessage({
        id: "m-peer",
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: "bot-2",
      }),
    ).toBe(false);
    expect(
      isBotSystemMessage({
        id: "m-routine",
        createdBy: "agent",
        creationSource: "server",
        scheduledTaskId: "task-1",
      }),
    ).toBe(false);
    expect(
      isBotSystemMessage({
        id: "thread:import:deadbeef:continue",
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: { threadId: "old-1" },
      }),
    ).toBe(false);
  });
});
