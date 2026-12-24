import { assert, it } from "@effect/vitest";

import { nukoContinueText, nukoSafetyCut } from "./safetyStop.ts";
import {
  answered,
  attached,
  boundary,
  called,
  refusal,
  returned,
  said,
  transcript,
  type Entry,
} from "./safetyStop.testkit.ts";

const thinking = answered("thinking", { type: "thinking" }, "refused", null);
const pieceType = (entry: object) => ("type" in entry ? entry.type : undefined);
const pieces: Record<string, (id: string) => ReadonlyArray<Entry>> = {
  prompt: (id) => [said(id)],
  meta: (id) => [said(id, { isMeta: true })],
  queued: (id) => [attached(id, { type: "queued_command", commandMode: "prompt" })],
  progress: (id) => [{ uuid: id, type: "progress" } as Entry],
  synthetic: (id) => [
    { uuid: id, type: "assistant", message: { id, model: "<synthetic>", content: [] } } as Entry,
  ],
  refusedReply: (id) => [
    answered(id, { type: "text" }, id, "refusal"),
    said(`${id}-retry`, { isMeta: true, refusedMessageId: id }),
  ],
  refusedCall: (id) => [
    called(id, id, id, {}, "refusal"),
    returned(`${id}-result`, id, { refusalRetry: true }),
  ],
  refusedRan: (id) => [called(id, id, id, {}, "refusal"), returned(`${id}-result`, id)],
  call: (id) => [called(id, id), returned(`${id}-result`, id)],
  parallel: (id) => [
    called(id, id),
    called(`${id}-b`, `${id}-b`, id),
    returned(`${id}-b-result`, `${id}-b`),
    returned(`${id}-result`, id, { parentUuid: id }),
  ],
};

it("cuts every order of entries after an answer to a whole, unflagged conversation", () => {
  const names = Object.keys(pieces);
  const wrong: Array<string> = [];
  const check = (order: ReadonlyArray<string>, ending: ReadonlyArray<Entry>, preserved = false) => {
    const groups = order.map((name, index) => pieces[name]!(`${name}${index}`));
    const uuids = groups
      .flat()
      .flatMap((entry) => (pieceType(entry) === "progress" ? [] : [entry.uuid]));
    const compactMetadata = { preservedMessages: { anchorUuid: "summary", uuids } };
    const summary = said("summary", { isCompactSummary: true });
    const entries = transcript(
      said("one"),
      answered("a", {}),
      ...groups.flat(),
      ...(preserved ? [{ ...boundary, compactMetadata }, summary] : []),
      ...ending,
    );
    const lastCall = order.findLastIndex((name) => name === "call" || name === "parallel");
    const removed = new Set(
      [...groups.slice(Math.max(lastCall, 0)).flat(), ...ending].map(({ uuid }) => uuid),
    );
    const cut = nukoSafetyCut(entries);
    const byUuid = new Map(entries.map((entry) => [entry.uuid, entry]));
    if (preserved)
      uuids.forEach((uuid, index) =>
        byUuid.set(uuid, { uuid, parentUuid: uuids[index - 1] ?? "summary" }),
      );
    const reached = new Set<string>();
    for (let at = cut?.at; at != null; at = byUuid.get(at)?.parentUuid ?? undefined)
      reached.add(at);
    const kept = (uuid: string) =>
      reached.has(uuid) || reached.has(byUuid.get(uuid)?.parentUuid ?? "");
    const refusedRan = order.flatMap((name, index) =>
      name === "refusedRan" && index > lastCall ? [`${name}${index}`] : [],
    );
    const named =
      lastCall < 0 ? [] : groups[lastCall]!.filter(({ uuid }) => !uuid.endsWith("result"));
    if (
      !reached.has(preserved ? "summary" : "a") ||
      [...removed].some((uuid) => reached.has(uuid)) ||
      entries.some(
        ({ uuid }) => byUuid.has(`${uuid}-result`) && reached.has(uuid) && !kept(`${uuid}-result`),
      ) ||
      cut?.tools.join() !== [...named.map(({ uuid }) => uuid), ...refusedRan].join()
    )
      wrong.push(`${order.join(" > ")}${preserved ? " (preserved)" : ""}`);
  };
  const grow = (order: ReadonlyArray<string>) => {
    check(order, refusal());
    if (order.length === 5) return;
    check(order, [thinking, ...refusal()]);
    check(order, refusal(), true);
    for (const name of names) grow([...order, name]);
  };
  grow([]);
  assert.deepEqual(wrong.slice(0, 5), []);
});

const step = [called("c", "Write", "c", { file_path: "/a.md" }), returned("r", "c")];
const queued = attached("steer", { type: "queued_command", commandMode: "prompt" });

it("removes a flagged prompt with everything that joined it", () => {
  const joined = [said("two"), said("meta", { isMeta: true }), queued];
  const cut = nukoSafetyCut(transcript(said("one"), answered("a", {}), ...joined, ...refusal()));
  assert.deepInclude(cut, { after: "message", at: "a", tools: [], droppedMessage: false });
});

it("never cuts at a progress entry", () => {
  const entries = transcript(
    said("one"),
    answered("a", {}),
    ...pieces.progress!("p"),
    said("two"),
    ...refusal(),
  );
  assert.equal(nukoSafetyCut(entries)?.at, "a");
});

it("does not take a block of the refused reply for an answer, and names the tools", () => {
  const cut = nukoSafetyCut(transcript(said("one"), ...step, queued, thinking, ...refusal()));
  assert.deepInclude(cut, {
    after: "tool",
    at: "one",
    tools: ["Write /a.md"],
    droppedMessage: true,
  });
});

it("does not take Claude Code's own interrupt entry for a removed message", () => {
  const interrupted = said("interrupted", { interruptedByCancel: true });
  const cut = nukoSafetyCut(transcript(said("one"), ...step, ...refusal(), interrupted));
  assert.isFalse(cut?.droppedMessage);
});

it("names a refused call only when it really ran", () => {
  const refused = called("w", "Write", "refused", { file_path: "/b.md" }, "refusal");
  const tools = (result: Entry) =>
    nukoSafetyCut([
      ...transcript(said("one"), ...step, refused, result, ...refusal()),
      { type: "api-request-blob", message: returned("copy", "w").message },
    ])?.tools;
  assert.deepEqual(tools(returned("not-run", "w", { refusalRetry: true })), ["Write /a.md"]);
  assert.deepEqual(tools(returned("cut-off", "w", { toolDenialBeforeRun: true })), ["Write /a.md"]);
  assert.deepEqual(tools(returned("ran", "w")), ["Write /a.md", "Write /b.md"]);
});

it.each([
  { name: "a flagged one", flagged: said("kept"), at: "answer" },
  { name: "none flagged", flagged: answered("kept", {}), at: "kept" },
])("treats messages a compaction preserved as part of the chain: $name", ({ flagged, at }) => {
  const uuids = ["prompt", "answer", "kept"];
  const compactMetadata = { preservedMessages: { anchorUuid: "summary", uuids } };
  const entries = transcript(
    said("prompt"),
    answered("answer", {}),
    flagged,
    { ...boundary, compactMetadata },
    said("summary", { isCompactSummary: true }),
    ...refusal(),
  );
  assert.equal(nukoSafetyCut(entries)?.at, at);
});

it("goes back to the summary of a compaction that preserved nothing", () => {
  const summary = said("summary", { isCompactSummary: true });
  const entries = transcript(said("old"), boundary, summary, said("two"), ...refusal());
  assert.equal(nukoSafetyCut(entries)?.at, "summary");
});

it("has no cut for a file it cannot follow", () => {
  assert.isUndefined(nukoSafetyCut(undefined));
  assert.isUndefined(nukoSafetyCut(transcript(said("one", { parentUuid: "missing" }))));
});

it.each(["message", "tool"] as const)("says background work ended, after a stopped %s", (after) => {
  const cut = { after, at: "tip", tools: ["Bash"], droppedMessage: false };
  assert.include(nukoContinueText(cut, false, true, undefined), "start again what you still need");
  assert.notInclude(nukoContinueText(cut, false, false, undefined), "Background commands");
});

it("tells a background wake which refused calls really ran", () => {
  const cut = {
    after: "message",
    at: "tip",
    tools: ["Write /a.md"],
    droppedMessage: false,
  } as const;
  const text = nukoContinueText(cut, true, false, cut);
  assert.include(text, "a background update");
  assert.include(text, "already run: Write /a.md");
});
