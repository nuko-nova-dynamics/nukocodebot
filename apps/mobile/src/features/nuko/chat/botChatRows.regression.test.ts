import * as NodeFS from "node:fs";

import { expect, it } from "vite-plus/test";

const read = (path: string) =>
  NodeFS.readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/\/\/ nuko:[^\n]*/g, "")
    .replace(/\s+/g, " ");
const feed = read("../../threads/ThreadFeed.tsx");
const rows = read("./nukoBotRows.tsx");

const between = (source: string, start: string, end: string) => {
  const from = source.indexOf(start);
  expect(from, `ThreadFeed.tsx no longer has: ${start}`).toBeGreaterThan(-1);
  const to = source.indexOf(end, from);
  expect(to, `ThreadFeed.tsx no longer has: ${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
};

// Regression for c162d8afb1
it("c162d8afb1 a Bot's reply is drawn inside its bubble, with no row of buttons under it", () => {
  const reply = between(feed, "function AssistantMessageRow(", " function renderFeedEntry(");
  const bubble = between(reply, "<NukoBotBubble", "</NukoBotBubble>");
  expect(bubble).toContain("bot={props.bot}");
  expect(bubble).toContain("<AssistantMarkdownContent");
  expect(bubble).toContain("<MessageAttachmentList");
  expect(reply).toContain("showAssistantMeta && props.bot === null ? (");
  expect(reply).not.toContain("<BotNameLine");
  expect(between(feed, "<AssistantMessageRow ", "/>")).toContain(" bot={props.bot} ");
});

// Regression for c162d8afb1
it("c162d8afb1 the feed still draws its rows through Nuko, and the user's bubble is still found", () => {
  expect(feed).toContain("const nukoRenderFeedEntry = nukoBotRows(renderFeedEntry);");
  expect(feed).toContain("{nukoRenderFeedEntry(info, {");
  for (const name of ["USER_BUBBLE_CLASS", "META_ROW_CLASS"]) {
    const className = new RegExp(`const ${name} = "([^"]+)";`).exec(rows)?.[1];
    expect(className).toBeDefined();
    expect(feed, `${name} matches nothing upstream draws`).toContain(`className="${className}`);
  }
});
