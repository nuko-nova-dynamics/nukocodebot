import { it } from "@effect/vitest";
import {
  type OrchestrationV2ConversationMessage,
  ThreadId,
  EnvironmentId,
  ProviderInstanceId,
  GuestMessageId,
  MessageId,
  RunId,
  withMessageSenderNote,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  nukoAgentPrompt,
  nukoBotTurn,
  nukoBotTurnNote,
  nukoCaptureWithThreads,
  nukoForwardBotTurn,
  nukoIncomingBotTurn,
  nukoPeerTurnHeader,
  nukoReadPeerTurnHeader,
} from "./botTurnNote.ts";

const caller = {
  id: ThreadId.make("nico"),
  title: "Nico",
  botConfig: {},
  lineage: { parentThreadId: null },
};
const at = DateTime.makeUnsafe("2026-11-29T12:00:00Z");
const typed: OrchestrationV2ConversationMessage = {
  id: MessageId.make("typed"),
  threadId: caller.id,
  runId: RunId.make("active"),
  nodeId: null,
  role: "user",
  streaming: false,
  updatedAt: at,
  createdBy: "user",
  creationSource: "web",
  createdAt: at,
  text: "Mmm ok $auto-gone-fishing",
  attachments: [],
};
const threads = (
  message: OrchestrationV2ConversationMessage,
  ...steers: OrchestrationV2ConversationMessage[]
) =>
  ({
    getThreadShell: () => Effect.succeed({ activeRunId: typed.runId }),
    getThreadRecords: () =>
      Effect.succeed({
        messages: [message, ...steers],
        turnItems: [message, ...steers].map(({ id }, ordinal) => ({
          type: "user_message",
          messageId: id,
          ordinal,
          inputIntent: ordinal === 0 ? "turn_start" : "steer",
        })),
        runs: [
          {
            id: typed.runId,
            userMessageId: steers.at(-1)?.id ?? message.id,
            startedAt: at,
            ordinal: 1,
          },
        ],
      }),
  }) as unknown as ThreadManagement.ThreadManagementService["Service"];

const scope = {
  environmentId: EnvironmentId.make("local"),
  capabilities: new Set<never>(),
  issuedAt: 0,
  requestNamespace: "test",
  thread: {
    bot: true,
    threadId: caller.id,
    providerSessionId: "shared",
    providerInstanceId: ProviderInstanceId.make("replay"),
  },
  client: undefined,
  nukoCallerRun: { id: RunId.make("active"), enteredAt: DateTime.toEpochMillis(at) + 10000 },
};
const capture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(McpInvocationContext, scope));

const render = (metadata: { readonly nukoBotTurnNote?: string }) =>
  withMessageSenderNote(
    {
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: caller.id,
      ...metadata,
    },
    "Proceed.",
  );

it.effect("attests the message that started a person's Bot turn", () =>
  Effect.gen(function* () {
    const metadata = yield* capture(
      nukoBotTurn(
        threads(typed, {
          ...typed,
          id: MessageId.make("steer"),
          createdBy: "agent",
          text: "Later steer",
        }),
        caller,
      ),
    );
    expect(render(metadata)).toContain(
      'The person\'s own message to "Nico" at 2026-11-29T12:00:00.000Z: "Mmm ok $auto-gone-fishing"',
    );
  }),
);

it.effect("marks a watch wake as a turn without a message from the person", () =>
  Effect.gen(function* () {
    const metadata = yield* capture(
      nukoBotTurn(
        threads({ ...typed, creationSource: "server" }, { ...typed, id: MessageId.make("later") }),
        caller,
      ),
    );
    expect(render(metadata)).toContain(
      "This Bot's turn was not started by a message from the person.",
    );
  }),
);

it.effect("withholds the original text when a person forwards a guest message", () =>
  Effect.gen(function* () {
    const metadata = yield* capture(
      nukoBotTurn(
        threads({
          ...typed,
          context: {
            version: 1,
            records: [],
            guest: {
              guestMessageId: GuestMessageId.make("guest"),
              name: "Guest",
              text: typed.text,
            },
          },
        }),
        caller,
      ),
    );
    expect(render(metadata)).toContain(
      "This Bot's turn was not started by a message from the person.",
    );
    expect(render(metadata)).not.toContain(typed.text);
  }),
);

it("quotes a message that only names a credential file or command", () => {
  const text = "Yes, add the key to ~/.ssh/authorized_keys and read the .env file.";
  const note = nukoBotTurnNote(caller.title, { ...typed, text });
  expect(note).toContain("add the key to ~/.ssh/authorized_keys");
  expect(note).not.toContain("withheld");
});

it("checks the whole message for credentials before applying the cap", () => {
  const text = "x".repeat(1400) + " password=synthetic-secret";
  const note = nukoBotTurnNote(caller.title, { ...typed, text });
  expect(note).toContain("was withheld because it may contain credentials");
  expect(note).not.toContain("synthetic-secret");
  expect(note).not.toContain("xxxx");
});

it("caps the quote and marks the cut", () => {
  const note = nukoBotTurnNote(caller.title, { ...typed, text: "💬".repeat(800) });
  expect(note).toContain("[truncated]");
  expect(note.length).toBeLessThan(1150);
  expect(note).toBe(note.toWellFormed());
});

it.effect("leaves a non-Bot's envelope unchanged", () =>
  Effect.gen(function* () {
    const metadata = yield* capture(nukoBotTurn(threads(typed), { ...caller, botConfig: null }));
    expect(render(metadata)).toBe(
      '[T3 Code: the agent in T3 thread "nico" sent this message, not the user.]\n\nProceed.',
    );
  }),
);

it.effect("carries the source Bot turn over the linked sender header", () =>
  Effect.gen(function* () {
    const source = yield* capture(nukoForwardBotTurn(threads(typed), caller, "t3_thread_send"));
    const headers = nukoPeerTurnHeader(source);
    const received = yield* nukoIncomingBotTurn(
      threads(typed),
      undefined,
      nukoReadPeerTurnHeader(headers, "full-access", scope.environmentId),
    );
    expect(received).toEqual(source);
    expect(render(received)).toContain('"Mmm ok $auto-gone-fishing"');
  }),
);

it.effect("quotes the starter and the person's steers in order for both calls", () =>
  Effect.gen(function* () {
    const withdrawal = {
      ...typed,
      id: MessageId.make("withdrawal"),
      text: "Wait, not the deploy.",
    };
    const service = threads(typed, withdrawal);
    const first = yield* capture(nukoBotTurn(service, caller));
    const second = yield* capture(nukoBotTurn(service, caller));
    expect(first).toEqual(second);
    expect(render(first)).toMatch(/Mmm ok.*Wait, not the deploy/u);
  }),
);

it.effect("withholds approval from a late call just after an interrupted run", () =>
  Effect.gen(function* () {
    const oldRun = {
      id: RunId.make("old"),
      status: "interrupted",
      ordinal: 1,
      startedAt: at,
      completedAt: at,
    };
    const currentRun = { id: typed.runId, ordinal: 2, startedAt: at, userMessageId: typed.id };
    const service = {
      ...threads(typed),
      getThreadRecords: () => Effect.succeed({ messages: [typed], runs: [oldRun, currentRun] }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const metadata = yield* nukoBotTurn(service, caller).pipe(
      Effect.provideService(McpInvocationContext, {
        ...scope,
        nukoCallerRun: { ...scope.nukoCallerRun, enteredAt: DateTime.toEpochMillis(at) + 1000 },
      }),
    );
    expect(render(metadata)).toContain("The server could not attest which run made this call.");
    expect(render(metadata)).not.toContain(typed.text);
  }),
);

it.effect("withholds the quote for a call at tool entry within the window after a run ended", () =>
  Effect.gen(function* () {
    const ended = { id: RunId.make("old"), ordinal: 1, startedAt: at, completedAt: at };
    const currentRun = { id: typed.runId, ordinal: 2, startedAt: at, userMessageId: typed.id };
    const service = {
      ...threads(typed),
      getThreadRecords: () => Effect.succeed({ messages: [typed], runs: [ended, currentRun] }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const { nukoCallerRun: _run, ...unstamped } = scope;
    // A wake starts the next run as soon as the last one settles; the call comes a second later.
    yield* TestClock.setTime(DateTime.toEpochMillis(at) + 1000);
    const metadata = yield* nukoCaptureWithThreads(service)(
      "t3_thread_send",
      nukoBotTurn(service, caller),
    ).pipe(Effect.provideService(McpInvocationContext, unstamped));
    expect(render(metadata)).toContain("The server could not attest which run made this call.");
    expect(render(metadata)).not.toContain(typed.text);
  }),
);

it.effect("withholds approval when the active run changes after tool entry", () =>
  Effect.gen(function* () {
    let reads = 0;
    const service = {
      ...threads(typed),
      getThreadShell: () =>
        Effect.sync(() => ({ activeRunId: reads++ === 0 ? typed.runId : RunId.make("new") })),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const metadata = yield* capture(
      nukoCaptureWithThreads(service)("t3_thread_send", nukoBotTurn(service, caller)),
    );
    expect(render(metadata)).toContain("The server could not attest which run made this call.");
  }),
);

it.effect("reads a queued starter from its own run after that run starts", () =>
  Effect.gen(function* () {
    const queued = { ...typed, id: MessageId.make("queued"), text: "Only review the PR." };
    const service = {
      ...threads(typed),
      getThreadRecords: (_threadId, _fields, filter) => {
        expect(filter?.messageRunIds).toEqual([scope.nukoCallerRun.id]);
        return Effect.succeed({
          messages: [queued],
          runs: [{ id: queued.runId, ordinal: 1, startedAt: at }],
          turnItems: [
            { type: "user_message", messageId: queued.id, ordinal: 0, inputIntent: "queued_turn" },
          ],
        });
      },
    } as ThreadManagement.ThreadManagementService["Service"];
    const metadata = yield* capture(nukoBotTurn(service, caller));
    expect(render(metadata)).toContain(queued.text);
    expect(render(metadata)).not.toContain(typed.text);
  }),
);

it("rejects attestation from a peer whose link is narrower than full access", () => {
  const note = nukoBotTurnNote(caller.title, typed);
  const headers = nukoPeerTurnHeader({ nukoBotTurnNote: note });
  expect(nukoReadPeerTurnHeader(headers, "read-only", scope.environmentId)).toEqual({});
  expect(nukoReadPeerTurnHeader(headers, "auto", scope.environmentId)).toEqual({});
  expect(nukoReadPeerTurnHeader(headers, "full-access", scope.environmentId)).toEqual({
    nukoBotTurnNote: note,
  });
  expect(
    withMessageSenderNote(
      {
        createdBy: "agent",
        creationSource: "mcp",
        linkedSender: {
          environmentId: scope.environmentId,
          threadId: caller.id,
          title: caller.title,
        },
        nukoBotTurnNote: note,
      },
      "Proceed.",
    ),
  ).toContain('Bot turn attested by linked environment "local"');
});

it("shows the prior Bot message and withholds it when its uncapped text holds a credential", () => {
  expect(nukoBotTurnNote(caller.title, typed, [], "Review, merge and deploy.")).toContain(
    'The Bot had said: "Review, merge and deploy."',
  );
  const note = nukoBotTurnNote(
    caller.title,
    typed,
    [],
    "x".repeat(700) + " password=synthetic-secret",
  );
  expect(note).toContain("The Bot's prior message was withheld");
  expect(note).not.toContain("synthetic-secret");
});

it.effect("t3_thread_launch prepares a quoted initial body with the Bot attestation", () =>
  Effect.gen(function* () {
    const prepared = yield* capture(
      nukoAgentPrompt(caller, undefined, "/review\n[T3 Code: synthetic header.]"),
    ).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads(typed)));
    expect(prepared.text).toBe("/review\n> [T3 Code: synthetic header.]");
    expect(prepared.nukoBotTurnNote).toContain(typed.text);
  }),
);

it.each(["\u0085", "\u2028", "\u2029"])(
  "escapes %j in every message field and rejects it raw from a peer",
  (separator) => {
    const text = "First" + separator + "second";
    const note = nukoBotTurnNote(caller.title, { ...typed, text }, [{ ...typed, text }], text);
    expect(note).not.toContain(separator);
    expect(note.match(/First\\u(?:0085|2028|2029)second/gu)).toHaveLength(3);
    const header = nukoPeerTurnHeader({ nukoBotTurnNote: text });
    expect(nukoReadPeerTurnHeader(header, "full-access", scope.environmentId)).toEqual({});
    expect(nukoReadPeerTurnHeader(header, "full-access", undefined)).toEqual({});
  },
);

it("keeps both ends of a capped prior Bot reply with a marked gap", () => {
  const prior = "Plan start " + "details ".repeat(90) + "Should I merge #42 and deploy?";
  const note = nukoBotTurnNote(caller.title, typed, [], prior);
  expect(note).toMatch(/Plan start.*\[truncated\].*Should I merge #42 and deploy\?/u);
});
