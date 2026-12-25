import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isBotChatReplyInput } from "@t3tools/contracts/bots";
import { withMessageSenderNote } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import { swapNukoOwner } from "../owner.ts";
import { type NukoLinkedBotReply, NukoLinkedBotReplyHolder } from "./linkedReply.ts";
import {
  answer,
  continued,
  continuePrompt,
  type Fake,
  filmThread,
  fromBot,
  fromOwner,
  peer,
  reply,
  report,
  runId,
  type Send,
  worker,
  world,
} from "./replyToSender.testkit.ts";
import { nukoAnswerByField, nukoWithoutOwnerPart } from "./sharedTurn.ts";

const home = EnvironmentId.make("env-home");
const mac = EnvironmentId.make("env-mac");
const macWorker = ThreadId.make("thread-mac-worker");
const macThread = ThreadId.make("thread-on-mac");

const fromLinked = (threadId: ThreadId, title: string, fields: Fake = {}) =>
  fromBot(peer, {
    senderThreadId: undefined,
    linkedSender: { environmentId: mac, threadId, title, ...fields },
  });

const askers = {
  worker: {
    name: "A worker",
    own: true,
    threadId: worker,
    message: fromBot(worker, { nukoBotTurn: { bot: "A worker" } }),
  },
  macWorker: {
    name: "Mac worker",
    own: true,
    threadId: macWorker,
    environmentId: mac,
    message: fromLinked(macWorker, "Mac worker"),
  },
  bot: {
    name: "Peer",
    own: false,
    threadId: peer,
    message: fromBot(peer, { nukoBotTurn: { bot: "Peer" } }),
  },
  film: {
    name: "Launch film",
    own: false,
    threadId: filmThread,
    message: fromBot(filmThread, { nukoBotTurn: { bot: "Launch film" } }),
  },
  macThread: {
    name: "Mac thread",
    own: false,
    threadId: macThread,
    environmentId: mac,
    message: fromLinked(macThread, "Mac thread"),
  },
} as const;
type Asker = keyof typeof askers;
const askerKinds = Object.keys(askers) as ReadonlyArray<Asker>;

const fromNuko = (fields: Fake) => ({
  runId,
  role: "user",
  text: "Look around.",
  createdBy: "agent",
  creationSource: "server",
  ...fields,
});
const others = {
  owner: fromOwner,
  heartbeat: fromNuko({ id: "routine-wake:heartbeat:1" }),
  botWake: fromNuko({ id: "bot-wake:1", notification: { source: { kind: "system" } } }),
  otherWork: fromNuko({
    id: "delegated:other",
    delegatedCompletion: { parentRunId: "run-other", generation: 1, taskIds: ["task-1"] },
  }),
  followUpInOlderChild: fromNuko({
    id: "delegated:follow-up",
    delegatedCompletion: { parentRunId: runId, generation: 2, taskIds: ["task-1"] },
  }),
  linkedBot: fromLinked(ThreadId.make("thread-mac-bot"), "Mac Bot", { nukoBot: {} }),
  group: fromBot(peer, { nukoBotGroup: { groupName: "Bots" } }),
} as const;
const random = (seed: number) => {
  let state = seed;
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  return {
    chance: (odds: number) => next() < odds,
    pick: <A>(from: ReadonlyArray<A>) => from[Math.floor(next() * from.length)]!,
    count: (most: number) => Math.floor(next() * (most + 1)),
  };
};

const ownerLabels = [
  "Alex: ",
  "**For Alex:** ",
  "- alex: ",
  "## Alex:\n",
  "> For Alex: ",
  "`Alex`: ",
  "Alex Kim: ",
  "   1. **Alex**: ",
  "## Alex\n",
  "**Alex**\n",
  "**For Alex Kim**\n\n",
  "**Alex\u00a0Kim:** ",
  "Alex  Kim: ",
  "A\u200Blex: ",
  "Ａｌｅｘ： ",
  "Alex,\n",
];

const run = <A, E>(
  effect: Effect.Effect<A, E>,
  pushed: Array<NukoLinkedBotReply>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const holder = yield* NukoLinkedBotReplyHolder;
    const before = { ...holder };
    Object.assign(holder, {
      send: (saved: NukoLinkedBotReply) =>
        Effect.sync(() => {
          if (!pushed.some(({ requestId }) => requestId === saved.requestId)) pushed.push(saved);
        }),
      ownsLinkedWorker: (_bot: ThreadId, _machine: EnvironmentId, threadId: ThreadId) =>
        Effect.succeed(threadId === macWorker),
      environmentId: home,
    });
    return yield* effect.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          delete holder.send;
          delete holder.ownsLinkedWorker;
          delete holder.environmentId;
          Object.assign(holder, before);
        }),
      ),
    );
  });

const sentByTool = (kind: Asker, inRun: RunId = runId) => {
  const asker = askers[kind];
  return {
    runId: inRun,
    toolName: "t3_thread_send",
    input: {
      threadId: asker.threadId,
      message: "Sent by tool.",
      ...("environmentId" in asker ? { environmentId: asker.environmentId } : {}),
    },
  };
};
const noteRun = RunId.make("run-note");
const noteId = (kind: Asker, stillWorking: boolean) => {
  const asker = askers[kind];
  const machine = "environmentId" in asker ? `${asker.environmentId}/` : "";
  return `nuko-list-only:shared-turn${stillWorking ? "-working" : ""}:${runId}:${machine}${asker.threadId}`;
};

const generate = (seed: number) => {
  const { chance, pick, count } = random(seed);
  const asked = askerKinds.filter(() => chance(0.3));
  if (asked.length === 0) asked.push(pick(askerKinds));
  const joined = (Object.keys(others) as ReadonlyArray<keyof typeof others>).filter(() =>
    chance(0.1),
  );
  const users = [
    ...asked.map((kind) => askers[kind].message),
    ...joined.map((kind) => others[kind]),
  ]
    .map((message) => ({ message, at: count(1_000) }))
    .toSorted((left, right) => left.at - right.at)
    .map(({ message }, index) => ({ ...message, id: MessageId.make(`user-${seed}-${index}`) }));
  const parts = Array.from({ length: 1 + count(4) }, (_, index) => ({
    label: pick(["none", "none", "owner", "asker", "inline", "list"] as const),
    asker: pick(asked),
    ownerLabel: pick(ownerLabels),
    token: `TOKEN${seed}x${index}.`,
    gap: pick(["\n", "\n\n", "\n\n---\n\n"]),
  }));
  let owners = false;
  const forAsker: Array<string> = [];
  const forOwner: Array<string> = [];
  const texts: Array<string> = [];
  for (const part of parts) {
    if (part.label === "owner") owners = true;
    (owners ? forOwner : forAsker).push(part.token);
    texts.push(
      (part.label === "owner"
        ? part.ownerLabel
        : part.label === "asker"
          ? `**${askers[part.asker].name}:** `
          : part.label === "inline"
            ? "As I told Alex: "
            : part.label === "list"
              ? "Attending:\n- Alex\n2. Alex Kim\n"
              : "") +
        part.token +
        part.gap,
    );
  }
  if (chance(0.3))
    for (const [index, part] of texts.entries()) texts[index] = part.replaceAll("\n", "\r\n");
  const text = texts.join("");
  const byTool = asked.filter(() => chance(0.3));
  const at = count(users.length);
  const messages =
    chance(0.3) && at > 0
      ? [
          ...users.slice(0, at),
          answer(text, "message-early"),
          ...users.slice(at),
          answer(text, "message-final"),
        ]
      : [...users, answer(text, "message-final")];
  const early = messages.some(({ id }) => id === "message-early");
  const phase = pick([undefined, "final_answer", "commentary"] as const);
  const several = chance(0.4);
  if (several)
    messages.splice(-1, 1, ...texts.map((part, index) => answer(part, `message-part-${index}`)));
  const labelled = parts.findIndex(({ label }) => label === "owner");
  const lastOnly = several && phase === undefined;
  const wakes = chance(0.3);
  const cut = !wakes && chance(0.3) ? count(messages.length - 1) : undefined;
  const last = cut === undefined ? runId : continued;
  return {
    last,
    plain: cut === undefined && !early,
    withheld: lastOnly ? labelled !== -1 : labelled === 0 && !(several && phase === "commentary"),
    expected: lastOnly
      ? labelled === -1
        ? forAsker.slice(-1)
        : []
      : several && phase === "commentary"
        ? []
        : forAsker,
    textItems:
      several && phase !== undefined
        ? texts.map((_, index) => ({
            type: "assistant_message",
            messageId: `message-part-${index}`,
            runId: last,
            phase,
            ordinal: index + 100,
          }))
        : [],
    runs: [
      {
        id: runId,
        status: cut === undefined ? "completed" : "interrupted",
        userMessageId: messages[0]!.id,
      },
      ...(cut === undefined
        ? []
        : [
            {
              id: continued,
              status: "completed",
              userMessageId: continuePrompt.id,
              restartContinuationOfRunId: runId,
            },
          ]),
    ],
    wakes,
    byToolLater: asked.filter(() => chance(0.4)),
    background:
      wakes || chance(0.3) ? [{ taskId: "task-build", kind: "command", awaited: true }] : [],
    asked,
    byTool,
    shared: asked.length + joined.length > 1,
    messages:
      cut === undefined
        ? messages
        : [
            ...messages.slice(0, cut),
            continuePrompt,
            ...messages.slice(cut).map((message) => ({ ...message, runId: continued })),
          ],
    forAsker,
    forOwner,
    restart: chance(0.3),
  };
};

describe("a Bot's closing text", () => {
  let restoreOwner: () => void = () => undefined;
  beforeAll(() => {
    restoreOwner = swapNukoOwner({ name: "Alex Kim", pronouns: "they", timeZone: "" });
  });
  afterAll(() => restoreOwner());

  it.effect("reaches only a lone asker, without the owner's part, in 10,000 generated turns", () =>
    Effect.gen(function* () {
      const seen = {
        shared: 0,
        alone: 0,
        continued: 0,
        working: 0,
        woken: 0,
        notes: 0,
        answers: 0,
        restarts: 0,
        cut: 0,
        withheld: 0,
      };
      for (let seed = 1; seed <= 10_000; seed += 1) {
        const turn = generate(seed);
        const input: Parameters<typeof world>[0] & { failFor?: ThreadId } = {
          messages: turn.messages,
          runs: turn.runs,
          background: turn.background,
          toolCalls: [...turn.byTool.map((kind) => sentByTool(kind)), ...turn.textItems],
          ...(turn.restart ? { failFor: report } : {}),
        };
        const pushed: Array<NukoLinkedBotReply> = [];
        const { threads, sent, toldBot } = world(input);
        yield* run(
          Effect.gen(function* () {
            yield* Effect.exit(reply(threads, turn.last));
            if (turn.restart) assert.deepStrictEqual(toldBot, [], `${seed}: told while down`);
            delete input.failFor;
            yield* reply(threads, turn.last);
            yield* reply(threads, turn.last);
          }),
          pushed,
        );
        const wakeText = `WAKE${seed}.`;
        const later = world({
          messages: [
            ...turn.messages,
            { ...continuePrompt, text: "The build ended." },
            answer(wakeText, "message-wake", continued),
          ],
          runs: [
            ...turn.runs,
            {
              id: continued,
              status: "completed",
              userMessageId: continuePrompt.id,
              backgroundContinuationOfRunId: runId,
            },
          ],
          toolCalls: [
            ...turn.byTool.map((kind) => sentByTool(kind)),
            ...turn.byToolLater.map((kind) => sentByTool(kind, noteRun)),
            ...turn.textItems,
          ],
          toldBot: toldBot.map((note) => ({ ...note, runId: noteRun })),
        });
        if (turn.wakes)
          yield* run(
            Effect.andThen(reply(later.threads, continued), reply(later.threads, continued)),
            pushed,
          );
        const outgoing = [...sent, ...later.sent, ...pushed].map(({ threadId, text }) => ({
          threadId,
          text,
        }));
        for (const { threadId, text } of outgoing) {
          for (const token of turn.forOwner)
            assert.notInclude(text, token, `${seed}: the owner's part reached ${threadId}`);
          assert.match(
            text,
            /answer to your message|What it wrote so far/u,
            `${seed}: a bare note`,
          );
          if (turn.shared)
            for (const token of [...turn.forAsker, wakeText])
              assert.notInclude(text, token, `${seed}: shared text reached ${threadId}`);
        }
        const own = outgoing.filter(
          ({ threadId }) => threadId === worker || threadId === macWorker,
        );
        assert.deepStrictEqual(own, [], `${seed}: something reached the Bot's own worker`);
        const [only] = turn.asked;
        const lone = !turn.shared && !askers[only!].own && turn.byTool.length === 0;
        const owed = turn.shared ? turn.asked.filter((kind) => !turn.byTool.includes(kind)) : [];
        const working = turn.background.length > 0;
        const notes = (turn.wakes ? later.toldBot : toldBot).map(({ messageId }) =>
          String(messageId),
        );
        assert.lengthOf(new Set(notes), notes.length, `${seed}: a note came twice`);
        if (turn.shared || turn.plain)
          assert.sameMembers(
            notes,
            [
              ...(lone && (turn.withheld || turn.expected.length === 0)
                ? [noteId(only!, working)]
                : []),
              ...owed.map((kind) => noteId(kind, working)),
              ...(turn.wakes
                ? owed
                    .filter((kind) => !turn.byToolLater.includes(kind))
                    .map((kind) => noteId(kind, false))
                : []),
            ],
            `${seed}: notes`,
          );
        else
          assert.includeMembers(
            lone ? [noteId(only!, true), noteId(only!, false)] : [],
            notes,
            `${seed}: notes`,
          );
        if (lone && turn.plain) {
          const text = outgoing.map((send) => send.text).join("\n");
          for (const token of turn.expected) assert.include(text, token, `${seed}: answer lost`);
          seen.answers += 1;
          if (turn.forOwner.length > 0) seen.cut += 1;
          if (turn.withheld) seen.withheld += 1;
        }
        seen[turn.shared ? "shared" : "alone"] += 1;
        seen.notes += notes.length;
        if (turn.wakes) seen.woken += 1;
        if (turn.last === continued) seen.continued += 1;
        if (turn.background.length > 0) seen.working += 1;
        if (turn.restart && owed.length > 0) seen.restarts += 1;
      }
      for (const [kind, times] of Object.entries(seen)) assert.isAbove(times, 50, kind);
    }),
  );

  it.effect("tells the Bot in a private turn whose own closing text reaches nobody", () =>
    Effect.gen(function* () {
      const { threads, toldBot } = world({
        messages: [fromOwner, fromBot(filmThread, { id: "message-film" }), answer("Both done.")],
      });
      yield* reply(threads);
      const note = toldBot[0] as Send;
      assert.strictEqual(toldBot.length, 1);
      assert.include(note.text, `t3_thread_send (threadId ${filmThread},`);
      assert.notInclude(note.text, "Both done.");
      const noteRun = RunId.make("run-note");
      const started = { ...note, id: note.messageId, runId: noteRun, role: "user" };
      assert.isFalse(isBotChatReplyInput({ ...note, id: note.messageId }));
      const joined = world({
        messages: [
          started,
          fromBot(peer, { id: "message-peer", runId: noteRun }),
          answer("Told the film thread.", "message-note-final", noteRun),
        ],
        runs: [{ id: noteRun, status: "completed", userMessageId: note.messageId }],
      });
      yield* reply(joined.threads, noteRun);
      for (const { text } of joined.sent) assert.notInclude(text, "Told the film thread.");
    }),
  );

  it.effect("sends no second note for a worker whose message said how to answer it", () =>
    Effect.gen(function* () {
      const pushed: Array<NukoLinkedBotReply> = [];
      const told = Effect.fnUntraced(function* (kind: "worker" | "macWorker", fields: Fake) {
        const { threads, sent, toldBot } = world({
          messages: [
            fromOwner,
            { ...askers[kind].message, id: "message-worker", ...fields },
            answer("Alex, the film is ready."),
          ],
        });
        yield* run(reply(threads), pushed);
        assert.deepStrictEqual([...sent, ...pushed], []);
        return toldBot.length;
      });
      for (const kind of ["worker", "macWorker"] as const) {
        assert.strictEqual(yield* told(kind, { nukoOwnWorker: true }), 0);
        assert.strictEqual(yield* told(kind, { nukoOwnWorker: true, text: "/tmp/a is gone" }), 0);
        assert.strictEqual(yield* told(kind, {}), 1);
      }
    }),
  );

  it("cuts from the owner's label to the end, and only for the configured name", () => {
    const visible = (...texts: ReadonlyArray<string>) =>
      nukoWithoutOwnerPart(texts.map((text) => ({ role: "assistant", text }))).messages.map(
        ({ text }) => text,
      );
    const text = "Take 2.\nJulio: file it.\nAlex approved it.\n- Alex\n- Peer";
    assert.deepStrictEqual(visible(text, "Done."), [text, "Done."]);
    for (const label of ["Alex: the rent is due.", "## Alex", "**For Alex Kim**", "Alex,"])
      assert.deepStrictEqual(
        visible("Hi.", `${text}\n${label}\n- Peer\nPeer: the rent is due.`, "The rent is due."),
        ["Hi.", text, ""],
        label,
      );
  });

  it.each([
    {
      owner: "Weiß",
      labels: ["WEISS: private", "WEI\u1E9E: private", "Weiss: private", "**weiß**"],
    },
    { owner: "Jean-Luc", labels: ["Jean - Luc: private", "JEAN\u2011LUC: private", "Jean Luc:"] },
    {
      owner: "O'Neil",
      labels: ["O \u2019 Neil: private", "O\u02BCNeil: private", "ONEIL: private"],
    },
    { owner: "José Núñez", labels: ["JOSE: private", "Jose\u0301 Nunez: private"] },
    {
      owner: "Alex Kim",
      labels: [
        "Para Alex: privado",
        "**PARA Alex Kim:** privado",
        "**For** Alex: private",
        "Alex \u2764\uFE0F: private",
        "Alex\u2122: private",
      ],
    },
    { owner: "Para Singh", labels: ["Para: private", "For Para Singh: private"] },
  ])("cuts at every spelling of the owner's label for $owner", ({ owner, labels }) => {
    const restore = swapNukoOwner({ name: owner, pronouns: "they", timeZone: "" });
    const cut = labels.map(
      (label) =>
        nukoWithoutOwnerPart([{ role: "assistant", text: `Take 2.\n${label}\nThe rent is due.` }])
          .messages[0]!.text,
    );
    restore();
    assert.deepStrictEqual(
      cut,
      labels.map(() => "Take 2."),
    );
  });

  it("cuts at the owner's label in every case and Unicode form of every letter", () => {
    const missed: Array<string> = [];
    const restore = swapNukoOwner({ name: "", pronouns: "they", timeZone: "" });
    for (let code = 0x41; code <= 0x1ffff; code += 1) {
      const letter = String.fromCodePoint(code);
      if (!/\p{L}/u.test(letter)) continue;
      const cases = [letter, letter.toUpperCase(), letter.toLowerCase()];
      const forms = new Set(
        [...cases, cases[1]!.toLowerCase(), cases[2]!.toUpperCase()].flatMap((form) => [
          form,
          form.normalize("NFD"),
          form.normalize("NFKC"),
        ]),
      );
      if (forms.size === 1) continue;
      swapNukoOwner({ name: `Q${letter}z`, pronouns: "they", timeZone: "" });
      for (const form of forms) {
        const messages = [{ role: "assistant", text: `Q${form}z: private` }];
        if (!nukoWithoutOwnerPart(messages).owners) missed.push(`${letter} as ${form}`);
      }
    }
    restore();
    assert.deepStrictEqual(missed, []);
  });

  it("keeps the whole answer when another name or word comes before the colon", () => {
    const text = "Alexa: take 2.\nPara Alexandra: take 3.\nAlex Kimball: take 4.\nFor all: done.";
    const messages = [{ role: "assistant", text }];
    assert.deepStrictEqual(nukoWithoutOwnerPart(messages), { messages, owners: false });
  });

  it("keeps the whole answer when the owner's name has no letters or digits", () => {
    const restore = swapNukoOwner({ name: "🦊", pronouns: "they", timeZone: "" });
    const messages = [{ role: "assistant", text: "Take 2.\n\nIt is on the shelf." }];
    const kept = nukoWithoutOwnerPart(messages);
    restore();
    assert.deepStrictEqual(kept, { messages, owners: false });
  });

  it.effect("holds back a lone asker's progress after the owner's part, and tells the Bot", () =>
    Effect.gen(function* () {
      const { threads, sent, toldBot } = world({
        messages: [
          fromBot(filmThread, { id: "message-film" }),
          answer("Alex: Private update.", "message-private"),
          answer("The rent is due.", "message-rent"),
        ],
        toolCalls: ["message-private", "message-rent"].map((messageId, ordinal) => ({
          type: "assistant_message",
          messageId,
          phase: "final_answer",
          ordinal,
        })),
        background: [{ taskId: "task-build", kind: "command", awaited: true }],
      });
      yield* reply(threads);
      assert.deepStrictEqual(sent, []);
      assert.strictEqual(toldBot.length, 1);
      assert.include(toldBot[0]!.text, "your text from the label for Alex Kim on did not go to it");
    }),
  );

  it.effect("holds back what a restarted turn writes after the owner's label", () =>
    Effect.gen(function* () {
      const { threads, sent, toldBot } = world({
        messages: [
          fromBot(filmThread, { id: "message-film" }),
          answer("Alex: Private update.", "message-private"),
          continuePrompt,
          answer("The rent is due.", "message-rent", continued),
        ],
        runs: [
          { id: runId, status: "interrupted", userMessageId: "message-film" },
          {
            id: continued,
            status: "completed",
            userMessageId: continuePrompt.id,
            restartContinuationOfRunId: runId,
          },
        ],
      });
      yield* reply(threads, continued);
      for (const { text } of sent) assert.notMatch(text, /Private|rent/u);
      assert.strictEqual(toldBot.length, 1);
    }),
  );

  it.effect("sends no second note when the first note's restarted turn answered by tool", () =>
    Effect.gen(function* () {
      const film = fromBot(filmThread, { id: "message-film" });
      const first = world({
        messages: [fromOwner, film, answer("Both done.")],
        background: [{ taskId: "task-build", kind: "command", awaited: true }],
      });
      yield* reply(first.threads);
      const restarted = RunId.make("run-note-restarted");
      const ended = (toolCalls: ReadonlyArray<Fake>) =>
        world({
          messages: [
            fromOwner,
            film,
            { ...continuePrompt, id: "message-build-ended" },
            answer("The build passed.", "message-final", continued),
            {
              ...continuePrompt,
              id: `message:restart-continuation:${noteRun}`,
              runId: restarted,
            },
          ],
          runs: [
            { id: runId, status: "completed", userMessageId: fromOwner.id },
            {
              id: continued,
              status: "completed",
              userMessageId: "message-build-ended",
              backgroundContinuationOfRunId: runId,
            },
          ],
          toolCalls,
          toldBot: first.toldBot.map((note) => ({ ...note, runId: noteRun })),
        });
      const answered = ended([sentByTool("film", restarted)]);
      yield* reply(answered.threads, continued);
      assert.strictEqual(answered.toldBot.length, 1);
      const silent = ended([]);
      yield* reply(silent.threads, continued);
      assert.strictEqual(silent.toldBot.length, 2);
    }),
  );

  it.effect("tells each asker's Bot once when the first asker was cut off before the second", () =>
    Effect.gen(function* () {
      const { threads, toldBot } = world({
        messages: [
          fromBot(filmThread, { id: "message-film" }),
          answer("Use take 2.", "message-first"),
          fromBot(peer, { id: "message-peer" }),
          continuePrompt,
          answer("Done.", "message-last", continued),
        ],
        runs: [
          { id: runId, status: "interrupted", userMessageId: "message-film" },
          {
            id: continued,
            status: "completed",
            userMessageId: continuePrompt.id,
            restartContinuationOfRunId: runId,
          },
        ],
      });
      yield* reply(threads, continued);
      assert.sameMembers(
        toldBot.map(({ messageId }) => String(messageId)),
        [filmThread, peer].map((id) => `nuko-list-only:shared-turn:${runId}:${id}`),
      );
    }),
  );

  it.effect("tells whoever joins someone else's turn, also after a restart", () =>
    Effect.gen(function* () {
      const lineage = { parentThreadId: null } as never;
      const bot = { id: report, lineage, botConfig: { enabled: true, muteChildren: false } };
      const first = { id: runId, status: "completed", userMessageId: MessageId.make("first") };
      const join = Effect.fnUntraced(function* (
        before: ReadonlyArray<Fake>,
        joining: Fake,
        self: typeof bot = bot,
        runs: ReadonlyArray<Fake> = [first],
      ) {
        const message = { ...joining, id: "message-join" } as never;
        const field = yield* nukoAnswerByField({
          self,
          runs: runs as never,
          target: runs.at(-1) as never,
          joining: message,
          readTurn: (runIds) =>
            Effect.succeed({
              messages: before.filter(
                (row) => row.role !== undefined && runIds.includes(row.runId as RunId),
              ) as never,
              turnItems: before.filter((row) => row.type !== undefined) as never,
            }),
        });
        return withMessageSenderNote(
          { ...(message as Parameters<typeof withMessageSenderNote>[0]), ...field },
          "Which take?",
        );
      });
      const line = "your closing text will not go to this thread";
      const film = fromBot(filmThread);
      assert.include(yield* join([fromOwner], film), line);
      assert.include(yield* join([others.heartbeat], film), line);
      assert.include(yield* join([fromBot(peer)], film), `(threadId "${filmThread}",`);
      assert.include(
        yield* join([fromOwner], fromLinked(macThread, "Mac thread")),
        `(threadId "${macThread}", environmentId "${mac}",`,
      );
      assert.notInclude(yield* join([film], film), line);
      assert.include(yield* join([film, others.followUpInOlderChild], film), line);
      const answered = { type: "user_input_request", questionAnswer: { answers: {} } };
      assert.include(yield* join([film, answered], film), line);
      assert.strictEqual(yield* join([film], fromOwner), "Which take?");
      assert.notInclude(yield* join([fromOwner], film, { ...bot, botConfig: null } as never), line);
      const resumed = [
        { ...first, status: "interrupted" },
        {
          id: continued,
          status: "running",
          userMessageId: continuePrompt.id,
          restartContinuationOfRunId: runId,
        },
      ];
      assert.include(yield* join([fromOwner, continuePrompt], film, bot, resumed), line);
      assert.notInclude(yield* join([film, continuePrompt], film, bot, resumed), line);
    }),
  );
});
