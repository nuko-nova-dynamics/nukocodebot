import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestratorMcpThreadRun,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import {
  isReplyEchoOfStarter,
  nukoWorkerReplyFields,
  replyNeedsBot,
  stripEchoedStarterText,
} from "./workerReplies.ts";
import { setNukoOwner } from "./owner.ts";

const TS = "2026-12-09T22:14:02.096Z";

const makeRun = (ordinal: number): OrchestratorMcpThreadRun => ({
  runId: RunId.make(`run-${ordinal}`),
  ordinal,
  status: "completed",
  providerInstanceId: ProviderInstanceId.make("claude_px"),
  model: "claude-opus-5-5",
  requestedAt: TS,
  startedAt: TS,
  completedAt: TS,
});

const makeLinkedScope = (input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env:peer"),
  requestNamespace: "peer-read",
  thread: undefined,
  client: {
    sessionId: "session-1",
    label: "hermes-home",
    access: "full-access",
    linked: true,
    peerEnvironmentId: EnvironmentId.make(input.environmentId),
    senderThread: {
      environmentId: EnvironmentId.make(input.environmentId),
      threadId: ThreadId.make(input.threadId),
      title: input.title,
    },
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

describe("replyNeedsBot replay on Dec 9 lead thread", () => {
  // Real replies from lead thread "Lead (Opus): launch worker threads on instabox" on hopper,
  // with OAuth tokens/IPs replaced by synthetic placeholders.
  const mustWake: ReadonlyArray<readonly [string, string]> = [
    [
      "Run 10: Needs Julio questions",
      [
        "I'm not done yet. Three of the six pieces are merged, and the other three workers are still building as of 3:32 PM ET.",
        "",
        "**Needs Julio** (already found, yes/no):",
        "1. Allow boxes to reach hermes-home on one port in the Tailscale policy, and publish that port?",
        "2. Sign in once to a Google account for boxes on hermes-home, for Neon on boxes?",
      ].join("\n"),
    ],
    [
      "Run 11: Tailscale policy blocker with question",
      [
        "Nico, on Julio's answers:",
        "",
        "**One thing blocks me: the Tailscale policy edit.** Julio said I may make it, but I can't reach the tailnet policy from here. Can you apply it the way the `tag:agentbox` grant was added on Dec 3?",
        "",
        "Or send me a Tailscale API access token through a secret request and I'll apply it. Either works; just tell me which.",
      ].join("\n"),
    ],
    [
      "Run 11 variant: Tailscale blocker without question mark",
      [
        "Nico, on Julio's answers:",
        "",
        "**One thing blocks me: the Tailscale policy edit.** I need a Tailscale change before boxes can connect. Add this next to the existing grant, or send me a Tailscale API access token.",
      ].join("\n"),
    ],
    [
      "Run 24 (5:11 PM ET): security answer addressed to Nico without question mark",
      [
        "Nico, here is the answer to Julio's security question. I'll send the sign-in link as soon as it's ready on hermes-home.",
        "",
        "**What Google sees: only hermes-home's public address, `203.0.113.10`, for all box Neon traffic.** Boxes never connect to Google themselves.",
        "",
        "After those, I'll rebuild the snapshot with agy and send the final report.",
      ].join("\n"),
    ],
    [
      "Run 25 (5:14 PM ET): time-limited sign-in link relay addressed to Nico",
      [
        "Nico, the Neon sign-in for boxes is ready on hermes-home. Please pass this to Julio:",
        "",
        "> Julio, this is the one Google sign-in for Neon on the worker boxes. Open this link on your phone or Mac, sign in with the Google account you want the boxes to use, and approve:",
        ">",
        "> https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=example&code_challenge=test&redirect_uri=https%3A%2F%2Fexample.test%2Fcallback&response_type=code&state=example",
        ">",
        '> The last page shows a code with a "Copy to clipboard" button. Copy it and send it back right away, because it expires within minutes.',
        "",
        "Still running:",
        "- PR 2 (delete on settle): last fix and review.",
        "The snapshot rebuild with agy comes after those, and then the final report.",
      ].join("\n"),
    ],
    [
      "Structural NEEDS BOT: prefix",
      "NEEDS BOT: Please pass this device code to Julio so the build can continue.\nThis isn't the final report.",
    ],
    [
      "Structural NEEDS <BotName>: prefix",
      "**NEEDS Nico:** Ready for the DNS cutover whenever Julio approves.",
    ],
    [
      "Imperative relay without Bot name or question mark",
      "Please pass this sign-in link to Julio so he can approve it.",
    ],
    [
      "Imperative need without Bot name or question mark",
      "I need a Tailscale change before the boxes can reach the relay.",
    ],
    [
      "Time-limited verification code without URL",
      "The verification code is 482910 and it expires in 5 minutes.",
    ],
    ["Bare imperative addressed to Bot (S1)", "Nico, apply the grant so I can finish."],
    [
      "Direct answer addressed to Bot (S1)",
      "Nico, the answer is yes. The other reviews are still running.",
    ],
    [
      "Bare device-login URL presented for action",
      "Open https://github.com/login/device and enter the code to finish.",
    ],
    [
      "Instabox agent claim URL",
      "Open https://dashboard.instabox.sh/dashboard/claim?code=ABCD-1234 to approve the new box.",
    ],
  ];

  const mustHold: ReadonlyArray<readonly [string, string]> = [
    [
      "Run 1: initial design draft progress",
      "Design draft written to docs/nuko/instabox-workers.md. Next I'm checking its code assumptions against the codebase map (still running), then sending it to Neon for review. This isn't the final report.",
    ],
    [
      "Run 3: review and ping test running",
      "Neon is reviewing the design. A ping test on a throwaway box is running and finishes in about 20 minutes. I'll start building once Neon's review is in. This isn't the final report.",
    ],
    [
      "Run 4: three workers running",
      "Three workers are running: PR1, PR5, and the Neon spike. The ping test on the throwaway box is still running. Once PR 1 merges, I'll start the lifetime, delegation and visibility PRs. This isn't the final report.",
    ],
    [
      "Run 5: test box deleted, waiting on workers",
      "The test box is deleted and the doc records the result. Waiting on PR 1, the Executor app and the Neon spike.",
    ],
    [
      "Run 6: checked Executor app PR, still waiting",
      "I checked the Executor app work myself. judiazm/fleet#120 is merged as `dc8e6f3`, and no Executor-made boxes are left. Still waiting on PR 1 and the Neon spike.",
    ],
    [
      "Run 8: PRs 2, 3 and 4 running in parallel",
      "PRs 2, 3 and 4 are running in parallel. PR 6 is still running too. PR 1 and the Executor app are merged. This isn't the final report.",
    ],
    [
      "Run 11 intermediate: worker researching Tailscale policy itself",
      "Julio's answers are in. Before anything goes to him, I need to find out how the Tailscale policy is managed and which Google hosts agy contacts.",
    ],
    [
      "Run 12: reminder of already-asked grant plus progress disclaimer",
      "Port 8890 is published on hermes-home. A request from hermes-home itself got 403 from the service, as expected for a caller that isn't a box.\n\nBoxes still can't connect until the Tailscale policy grant is applied. Waiting on your answer about that, and on PRs 2, 3, 4 and 7. This isn't the final report.",
    ],
    [
      "Run 13: acknowledgment addressed to Nico while self-diagnosing",
      "Thanks, Nico. The grant works. From a fresh worker box, hermes-home port 8890 connects and port 4773 is refused, so the grant opens only that one port.\n\nOne problem was found right away: the service on hermes-home can't confirm the box is a real worker. I'm diagnosing that on hermes-home now. PRs 2, 3, 4 and 7 are still building. This isn't the final report.",
    ],
    [
      "Run 17: holding sign-in link until PR 7 finishes",
      "Shared memory on boxes works end to end, and the test box is deleted.\n\nNeon is still off until Julio's sign-in. I'm holding the sign-in link until PR 7 proves that Google traffic from boxes goes only through hermes-home. PRs 2, 3, 4 and 7 are still building. This isn't the final report.",
    ],
    [
      "Run 20: Sol review blockers handled by a fix worker",
      "PR 2's re-check findings (two blockers, three should-fixes) are with the fix worker. It gets one more Sol check before merging. PR 3 and PR 7 are still running. This isn't the final report.",
    ],
    [
      "Run 22: restarted subagent",
      "Restarted PR 3. Its background test run was lost. It now reruns the checks, does Sol round 2, proves it on real boxes and merges. PR 2's fixes and PR 7 are still in progress. This isn't the final report.",
    ],
    [
      "Run 26: apology to Nico while regenerating link itself",
      "Sorry, Nico: the first session was tied to the worker's shell and died when its turn ended. I'm making a fresh link now.\n\nOnce that worker's turn has ended, I'll run a separate check that tmux still works. Only then will I send you the new link and the finish steps.",
    ],
    [
      "Descriptive short-lived tokens mention",
      "PR 6 merged. Boxes only get short-lived access tokens and never see the refresh token. PR 2 is still running. This isn't the final report.",
    ],
    [
      "Self-action 'I need a small code change' while CI runs (S2)",
      "I need a small code change. I'll make it while CI runs.",
    ],
    [
      "Status update quoting staging OAuth URL with response_type=code (S2)",
      "Checking staging callback https://staging.example.com/oauth/authorize?response_type=code while tests run.",
    ],
    [
      "Self-action infinitive 'I need to change' while working (S2)",
      "I need to change the build flag. I'll handle it while tests run.",
    ],
    [
      "Reading OAuth docs URL while tests run (S2)",
      "Reading https://docs.example.com/oauth2/authorize while tests run.",
    ],
    [
      "Reading bare OAuth URL without action cue (S2)",
      "Reading https://example.com/oauth2/authorize while tests run.",
    ],
    [
      "GitHub source link with /auth/login path",
      "Reviewing https://github.com/acme/app/blob/main/src/auth/login.ts while CI runs. This isn't the final report.",
    ],
    [
      "Question mark and please inside fenced code block",
      "Checking the helper while tests run:\n```ts\n// please apply this fix?\nconst ok = ready ? true : false;\n```\nStill waiting on the test suite.",
    ],
  ];

  it.each(mustWake)("wakes for %s", (_label, text) => {
    expect(replyNeedsBot(text, "Nico")).toBe(true);
  });

  it.each(mustHold)("holds %s", (_label, text) => {
    expect(replyNeedsBot(text, "Nico")).toBe(false);
  });
});

describe("nukoWorkerReplyFields", () => {
  const seedPeerThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly ownerBotThreadId: string;
    readonly ownerEnvironmentId: string;
    readonly runs: ReadonlyArray<{
      readonly ordinal: number;
      readonly starter: Record<string, unknown>;
      readonly answers: ReadonlyArray<string>;
    }>;
  }) {
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${input.threadId}, 'project-1', 'Lead worker', 'claudeAgent', 'full-access', 'default',
        ${TS}, ${TS}, ${JSON.stringify({
          linkOrigin: {
            sessionId: "session-1",
            nukoBotThreadId: input.ownerBotThreadId,
            nukoOriginEnvironmentId: input.ownerEnvironmentId,
          },
        })}
      )
    `;
    for (const run of input.runs) {
      const runId = RunId.make(`run-${run.ordinal}`);
      const starterId = MessageId.make(`msg-user-${run.ordinal}`);
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${input.threadId}, ${run.ordinal}, 'claudeAgent', NULL, 'completed', ${TS},
          ${JSON.stringify({ userMessageId: starterId })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          ${starterId}, ${input.threadId}, ${runId}, 'user', 0, ${TS}, ${TS},
          ${JSON.stringify(run.starter)}
        )
      `;
      for (const [index, text] of run.answers.entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${MessageId.make(`msg-assistant-${run.ordinal}-${index}`)},
            ${input.threadId}, ${runId}, 'assistant', 0, ${TS}, ${TS},
            ${JSON.stringify({ text })}
          )
        `;
      }
    }
  });

  it.effect(
    "classifies delegatedCompletion runs that need the owning Bot, holds progress, and skips manual observers",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("lead-thread-1");
        yield* seedPeerThread({
          threadId,
          ownerBotThreadId: "bot-nico",
          ownerEnvironmentId: "env:home",
          runs: [
            {
              ordinal: 23,
              starter: {
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: { parentRunId: "run-1", generation: 1, taskIds: ["t-1"] },
              },
              answers: [
                "PR 2 is back with the fix worker. PR 3 and PR 7 are still running. This isn't the final report.",
              ],
            },
            {
              ordinal: 24,
              starter: {
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: { parentRunId: "run-1", generation: 2, taskIds: ["t-2"] },
              },
              answers: [
                "PR 7 is merged and live.",
                "Nico, here is the answer to Julio's security question. What Google sees: only hermes-home's IP.",
              ],
            },
            {
              ordinal: 25,
              starter: {
                createdBy: "agent",
                creationSource: "server",
                notification: { source: { kind: "subagent" }, outcome: "completed" },
              },
              answers: [
                "Nico, the Neon sign-in for boxes is ready on hermes-home. Please pass this to Julio:\nhttps://accounts.google.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fexample.test",
              ],
            },
            {
              ordinal: 26,
              starter: {
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: { parentRunId: "run-1", generation: 3, taskIds: ["t-3"] },
              },
              answers: ["PR 3 is still running its tests. This isn't the final report."],
            },
            {
              ordinal: 27,
              starter: {
                createdBy: "agent",
                creationSource: "server",
                linkedSender: {
                  environmentId: "env:home",
                  threadId: "bot-nico",
                  title: "Nico",
                },
              },
              answers: ["Still running PR 3 tests. This isn't the final report."],
            },
          ],
        });

        const nicoScope = makeLinkedScope({
          environmentId: "env:home",
          threadId: "bot-nico",
          title: "Nico",
        });
        const observerScope = makeLinkedScope({
          environmentId: "env:home",
          threadId: "bot-observer",
          title: "Observer",
        });

        // Pure progress on a delegated-completion turn produces no reply wake.
        const progressOnly = yield* nukoWorkerReplyFields(
          nicoScope,
          { threadId, nukoWatchAfter: 22 },
          [makeRun(23)],
        );
        expect(progressOnly).toEqual({});

        // Run 24 (security answer) on a delegated-completion turn wakes Nico.
        const run24 = yield* nukoWorkerReplyFields(nicoScope, { threadId, nukoWatchAfter: 23 }, [
          makeRun(24),
          makeRun(23),
        ]);
        expect(run24.recentRuns?.find((r) => r.ordinal === 24)).toMatchObject({
          nukoReplyOrigin: "watcher",
          nukoReplyAsks: true,
        });

        // When actionable runs (24, 25) and a later quiet direct reply (27) arrive in one poll,
        // all actionable runs and the newest quiet direct reply are returned so end-wake
        // folding keeps Run 27.
        const twoActionable = yield* nukoWorkerReplyFields(
          nicoScope,
          { threadId, nukoWatchAfter: 23 },
          [makeRun(27), makeRun(26), makeRun(25), makeRun(24), makeRun(23)],
        );
        expect(twoActionable.recentRuns?.find((r) => r.ordinal === 24)).toMatchObject({
          nukoReplyOrigin: "watcher",
          nukoReplyAsks: true,
        });
        expect(twoActionable.recentRuns?.find((r) => r.ordinal === 25)).toMatchObject({
          nukoReplyOrigin: "watcher",
          nukoReplyAsks: true,
        });
        expect(
          twoActionable.recentRuns?.find((r) => r.ordinal === 26)?.nukoReplyOrigin,
        ).toBeUndefined();
        expect(twoActionable.recentRuns?.find((r) => r.ordinal === 27)).toMatchObject({
          nukoReplyOrigin: "watcher",
          nukoReplyAsks: false,
        });

        // Another Bot watching the same thread manually does not get autonomous-run wakes.
        const observer = yield* nukoWorkerReplyFields(
          observerScope,
          { threadId, nukoWatchAfter: 23 },
          [makeRun(26), makeRun(25), makeRun(24)],
        );
        expect(observer).toEqual({});
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );

  it.effect(
    "does not send autonomous wakes to a remote manual observer of a peer-local worker, while keeping direct replies (S4)",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const threadId = ThreadId.make("peer-local-worker-1");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${threadId}, 'project-1', 'Local peer worker', 'claudeAgent', 'full-access', 'default',
            ${TS}, ${TS}, ${JSON.stringify({ groupedUnderThreadId: "bot-local-on-peer" })}
          )
        `;
        const runs = [
          {
            ordinal: 1,
            starter: {
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: { parentRunId: "run-0", generation: 1, taskIds: ["t-1"] },
            },
            answer: "NEEDS BOT: Please approve the policy change.",
          },
          {
            ordinal: 2,
            starter: {
              createdBy: "agent",
              creationSource: "server",
              linkedSender: {
                environmentId: "env:home",
                threadId: "bot-observer",
                title: "Observer",
              },
            },
            answer: "Observer, apply the grant so I can finish.",
          },
        ] as const;
        for (const run of runs) {
          const runId = RunId.make(`run-${run.ordinal}`);
          const starterId = MessageId.make(`local-user-${run.ordinal}`);
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
            ) VALUES (
              ${runId}, ${threadId}, ${run.ordinal}, 'claudeAgent', NULL, 'completed', ${TS},
              ${JSON.stringify({ userMessageId: starterId })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
            ) VALUES
              (${starterId}, ${threadId}, ${runId}, 'user', 0, ${TS}, ${TS}, ${JSON.stringify(run.starter)}),
              (${MessageId.make(`local-assistant-${run.ordinal}`)}, ${threadId}, ${runId}, 'assistant', 0, ${TS}, ${TS}, ${JSON.stringify({ text: run.answer })})
          `;
        }

        const observerScope = makeLinkedScope({
          environmentId: "env:home",
          threadId: "bot-observer",
          title: "Observer",
        });

        // Autonomous run on a locally-owned peer worker is invisible to a remote manual observer.
        const autonomousOnly = yield* nukoWorkerReplyFields(
          observerScope,
          { threadId, nukoWatchAfter: 0 },
          [makeRun(1)],
        );
        expect(autonomousOnly).toEqual({});

        // Direct reply to the observer's own message still wakes it.
        const directReply = yield* nukoWorkerReplyFields(
          observerScope,
          { threadId, nukoWatchAfter: 1 },
          [makeRun(2), makeRun(1)],
        );
        expect(directReply.recentRuns?.find((r) => r.ordinal === 2)).toMatchObject({
          nukoReplyOrigin: "watcher",
          nukoReplyAsks: true,
        });
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});

describe("replyNeedsBot matches the owner's name", () => {
  it("wakes the Bot for a Needs section naming the current owner", () => {
    const reply = "Needs Alex: pick the staging region.";
    try {
      setNukoOwner({ name: "Julio", pronouns: "he" });
      expect(replyNeedsBot(reply)).toBe(false);
      expect(replyNeedsBot("Needs Julio: pick the staging region.")).toBe(true);
      setNukoOwner({ name: "Alex", pronouns: "they" });
      expect(replyNeedsBot(reply)).toBe(true);
      expect(replyNeedsBot("I'm still blocked on alex.")).toBe(true);
    } finally {
      setNukoOwner({ name: "Julio", pronouns: "he" });
    }
  });
});

it("wakes the Bot for a Needs header naming an owner whose name does not end in a letter", () => {
  try {
    for (const name of ["林", "Avery (QA)"]) {
      setNukoOwner({ name, pronouns: "they" });
      expect(replyNeedsBot(`Needs ${name}: pick the staging region.`)).toBe(true);
      expect(replyNeedsBot(`**Needs ${name}** — pick the staging region.`)).toBe(true);
      expect(replyNeedsBot(`Blocked on ${name}.`)).toBe(true);
      expect(replyNeedsBot(`Please relay the link to ${name}.`)).toBe(true);
    }
  } finally {
    setNukoOwner({ name: "Julio", pronouns: "he" });
  }
});

it("ends the owner's name at full-width punctuation but not at a longer name", () => {
  try {
    setNukoOwner({ name: "林", pronouns: "they" });
    expect(replyNeedsBot("Blocked on 林。")).toBe(true);
    expect(replyNeedsBot("Blocked on 林2.")).toBe(false);
    expect(replyNeedsBot("Blocked on 林子.")).toBe(false);
    setNukoOwner({ name: "Avery (QA)", pronouns: "they" });
    expect(replyNeedsBot("Blocked on Avery (QA)。")).toBe(true);
    setNukoOwner({ name: "Julio", pronouns: "he" });
    expect(replyNeedsBot("Blocked on Julio。")).toBe(true);
    expect(replyNeedsBot("Blocked on Julio_ops.")).toBe(false);
    expect(replyNeedsBot("Blocked on Julioé.")).toBe(false);
    expect(replyNeedsBot("Blocked on Julio\u02BCs review.")).toBe(true);
    expect(replyNeedsBot("Blocked on Julio's review.")).toBe(true);
  } finally {
    setNukoOwner({ name: "Julio", pronouns: "he" });
  }
});

it("wakes the Bot for an owner whose name lowercases to more letters, spelled as configured", () => {
  try {
    setNukoOwner({ name: "İpek", pronouns: "she" });
    expect(replyNeedsBot("Blocked on İpek.")).toBe(true);
    expect(replyNeedsBot("Needs İpek: pick the staging region.")).toBe(true);
  } finally {
    setNukoOwner({ name: "Julio", pronouns: "he" });
  }
});

describe("echo wake suppression", () => {
  const starter = [
    "From Nico: Please check the build status and reply NEEDS BOT: if blocked.",
    "Can you confirm whether the staging deploy finished?",
  ].join("\n");

  it("ignores replies that only echo or quote the Bot's own starter message", () => {
    expect(isReplyEchoOfStarter(starter, starter)).toBe(true);
    expect(replyNeedsBot(starter, "Nico", starter)).toBe(false);

    const quotedEcho = `Got it:\n> ${starter.split("\n").join("\n> ")}`;
    expect(isReplyEchoOfStarter(quotedEcho, starter)).toBe(true);
    expect(replyNeedsBot(quotedEcho, "Nico", starter)).toBe(false);

    // Quoting the Bot's NEEDS BOT instruction before a quiet progress note stays quiet.
    const quotedWithProgress = [
      "> From Nico: Please check the build status and reply NEEDS BOT: if blocked.",
      "Still running the integration suite; 4 shards remaining.",
    ].join("\n");
    expect(isReplyEchoOfStarter(quotedWithProgress, starter)).toBe(false);
    expect(stripEchoedStarterText(quotedWithProgress, starter)).toContain("Still running");
    expect(replyNeedsBot(quotedWithProgress, "Nico", starter)).toBe(false);

    // Quoting the Bot's message plus a genuine new question or blocker still wakes the Bot.
    const quotedWithRealBlocker = [
      "> From Nico: Please check the build status and reply NEEDS BOT: if blocked.",
      "NEEDS BOT: Staging deploy failed with HTTP 502; should I roll back?",
    ].join("\n");
    expect(replyNeedsBot(quotedWithRealBlocker, "Nico", starter)).toBe(true);

    // Unquoted lines matching a starter line (like standalone NEEDS BOT: or a repeated question)
    // must NOT be stripped when the reply is not a pure echo.
    const starterWithStandaloneMarker = [
      "Please inspect the staging job and end with:",
      "NEEDS BOT:",
      "if anything fails. Deploy now?",
      "- Done",
    ].join("\n");
    const quotedPlusUnquotedMarker = [
      "> Please inspect the staging job and end with:",
      "> NEEDS BOT:",
      "> if anything fails.",
      "NEEDS BOT:",
      "The staging job exited with status 1.",
    ].join("\n");
    expect(isReplyEchoOfStarter(quotedPlusUnquotedMarker, starterWithStandaloneMarker)).toBe(false);
    expect(replyNeedsBot(quotedPlusUnquotedMarker, "Nico", starterWithStandaloneMarker)).toBe(true);
    expect(replyNeedsBot("Deploy now?", "Nico", "Check staging.\nDeploy now?")).toBe(true);

    // Substantive replies with a new fenced code block or a short unquoted answer option are kept.
    const quotedWithNewJson = [
      "> From Nico: Please check the build status and reply NEEDS BOT: if blocked.",
      "```json",
      '{"port": 8080}',
      "```",
    ].join("\n");
    expect(isReplyEchoOfStarter(quotedWithNewJson, starter)).toBe(false);
    expect(replyNeedsBot(quotedWithNewJson, "Nico", starter)).toBe(false);
    expect(isReplyEchoOfStarter("Done", starterWithStandaloneMarker)).toBe(false);

    // Ordinary curly/straight quotation marks wrapping the two-paragraph starter are pure echoes.
    const twoParagraphStarter = [
      "From Nico: Please check the build status and reply NEEDS BOT: if blocked.",
      "",
      "Can you confirm whether the staging deploy finished?",
    ].join("\n");
    const curlyQuotedEcho = `You asked: “${twoParagraphStarter}”`;
    expect(isReplyEchoOfStarter(curlyQuotedEcho, twoParagraphStarter)).toBe(true);
    expect(replyNeedsBot(curlyQuotedEcho, "Nico", twoParagraphStarter)).toBe(false);

    // Mixed quote/unquoted boundary: quoting only the first line leaves an unquoted blocker active.
    const mixedBoundaryStarter = "If access is blocked, reply:\nNEEDS BOT: I need your approval.";
    const mixedBoundaryReply = "> If access is blocked, reply:\nNEEDS BOT: I need your approval.";
    expect(isReplyEchoOfStarter(mixedBoundaryReply, mixedBoundaryStarter)).toBe(false);
    expect(replyNeedsBot(mixedBoundaryReply, "Nico", mixedBoundaryStarter)).toBe(true);

    // Case-only code correction in a fenced or inline code span is substantive, not an echo.
    const caseStarter = "Fix the deploy script:\n```sh\necho $deployment_region\n```";
    const caseCorrectedReply = "> Fix the deploy script:\n```sh\necho $DEPLOYMENT_REGION\n```";
    expect(isReplyEchoOfStarter(caseCorrectedReply, caseStarter)).toBe(false);
    expect(
      isReplyEchoOfStarter(
        "Run `echo $DEPLOYMENT_REGION` now",
        "Run `echo $deployment_region` now",
      ),
    ).toBe(false);

    // A quoted starter containing a short fenced example plus a question is still a pure echo.
    const starterWithShortFence = "Run this:\n```sh\necho hi\n```\nDeploy now?";
    const quotedWithShortFence = `You asked: “${starterWithShortFence}”`;
    expect(isReplyEchoOfStarter(quotedWithShortFence, starterWithShortFence)).toBe(true);
    expect(replyNeedsBot(quotedWithShortFence, "Nico", starterWithShortFence)).toBe(false);

    // Unquoted fenced code preserves leading `>` (shell redirection) and Python indentation,
    // while an exact copy of a starter with a fenced `> out.log` still counts as a pure echo.
    const shellRedirectStarter = "Can you run this?\n```sh\n> out.log\n```";
    expect(isReplyEchoOfStarter(shellRedirectStarter, shellRedirectStarter)).toBe(true);
    expect(replyNeedsBot(shellRedirectStarter, "Nico", shellRedirectStarter)).toBe(false);
    const shellRedirectFixed = "> Can you run this?\n```sh\nout.log\n```";
    expect(isReplyEchoOfStarter(shellRedirectFixed, shellRedirectStarter)).toBe(false);
    const pythonIndentStarter = "Fix loop:\n```py\nfor x in xs:\n    send(x)\n```";
    const pythonIndentFixed = "> Fix loop:\n```py\nfor x in xs:\nsend(x)\n```";
    expect(isReplyEchoOfStarter(pythonIndentFixed, pythonIndentStarter)).toBe(false);

    // Wrapper prefix `re` does not match words like `Review` on verbatim starter repeats.
    const reviewStarter = "Review the logs. Are you seeing errors?";
    expect(isReplyEchoOfStarter(reviewStarter, reviewStarter)).toBe(true);
    expect(replyNeedsBot(reviewStarter, "Nico", reviewStarter)).toBe(false);
  });

  it.effect(
    "drops pure echo runs in nukoWorkerReplyFields so they never wake the watching Bot",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const threadId = ThreadId.make("thread:echo-worker");
        const botId = ThreadId.make("bot:nico");
        const botEnv = EnvironmentId.make("env:hermes");
        const scope = makeLinkedScope({
          environmentId: botEnv,
          threadId: botId,
          title: "Nico",
        });
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          ${threadId}, 'project-1', 'Echo worker', 'claudeAgent', 'full-access', 'default',
          ${TS}, ${TS}, ${JSON.stringify({ linkOrigin: { nukoBotThreadId: botId, nukoOriginEnvironmentId: botEnv } })}
        )
      `;
        const runId = RunId.make("run-1");
        const starterId = MessageId.make("msg-start-1");
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'claudeAgent', NULL, 'completed', ${TS},
          ${JSON.stringify({ userMessageId: starterId })}
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES
          (${starterId}, ${threadId}, ${runId}, 'user', 0, ${TS}, ${TS}, ${JSON.stringify({
            linkedSender: { environmentId: botEnv, threadId: botId },
            text: starter,
          })}),
          (${MessageId.make("msg-ans-1")}, ${threadId}, ${runId}, 'assistant', 0, ${TS}, ${TS}, ${JSON.stringify(
            {
              text: `Received:\n> ${starter.split("\n").join("\n> ")}`,
            },
          )})
      `;

        const result = yield* nukoWorkerReplyFields(scope, { threadId, nukoWatchAfter: 0 }, [
          makeRun(1),
        ]);
        expect(result).toEqual({});
      }).pipe(Effect.provide(Sqlite.layerMemory)),
  );
});
