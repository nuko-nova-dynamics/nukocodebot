/**
 * Protected regression tests: a Bot's heartbeat wake fits the message limit.
 */
import { assert, beforeEach, it } from "@effect/vitest";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import {
  HEARTBEAT_TEXT_MAX_CHARS,
  heartbeatRunText,
  type HeartbeatLocalWorker,
  type HeartbeatSnapshot,
} from "../../routines/heartbeat.ts";
import { type ProjectOpenPullRequest } from "../../pullRequests/github.ts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { routineRunText } from "../../routines/routineRunText.ts";
import { swapNukoOwner } from "../../owner.ts";
import { TEST_OWNER } from "../../testOwner.ts";

beforeEach(() => swapNukoOwner(TEST_OWNER));

// Regression for #664
it("#664 caps an oversized heartbeat snapshot under the message limit and keeps the useful items first", () => {
  // Shaped like the chief's area on Dec 11: about a thousand finished workers with long thread ids.
  const longId = (n: number) => `mcp:launch:${String(n).padStart(64, "0")}`;
  const workers: Array<HeartbeatLocalWorker> = Array.from({ length: 1_100 }, (_, n) => ({
    threadId: longId(n),
    title: `Worker ${n} ${"x".repeat(200)}`,
    runStatus: "completed",
    lastRunId: `run:${n}`,
    hasPendingRequest: false,
  }));
  for (let n = 0; n < 25; n += 1) {
    workers.push({
      threadId: longId(2_000 + n),
      title: `Old failure ${n}`,
      runStatus: "failed",
      lastRunId: `run:old:${n}`,
      hasPendingRequest: false,
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
  }
  workers.push({
    threadId: longId(9_999),
    title: "New failure",
    runStatus: "failed",
    lastRunId: "run:new",
    hasPendingRequest: false,
    updatedAt: "2026-12-11T23:30:00.000Z",
  });
  workers.push({
    threadId: longId(5_000),
    title: "Waiting on an approval",
    runStatus: "running",
    lastRunId: "run:approval",
    hasPendingRequest: true,
  });
  const pr = (n: number): ProjectOpenPullRequest => ({
    url: `https://github.com/acme/app/pull/${n}`,
    title: `PR ${n} ${"y".repeat(200)}`,
    repo: "acme/app",
    number: n,
    author: "teammate",
    state: "working",
    why: "checks running",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "REVIEW_REQUIRED",
    checksState: "PENDING",
    headSha: "a".repeat(40),
    commentCount: 0,
    reviewCount: 0,
    updatedAt: "2026-12-11T10:00:00.000Z",
  });
  const snapshot: HeartbeatSnapshot = {
    at: "2026-12-11T23:59:00.000Z",
    today: "2026-12-11",
    openWork: [],
    openWorkHidden: 0,
    goals: [],
    projects: Array.from({ length: 200 }, (_, n) => `Project ${n} (/home/projects/${n})`),
    routines: [
      ...Array.from({ length: 200 }, (_, n) => ({
        title: `Routine ${n}`,
        result: { kind: "nothing", text: "", at: "2026-12-11T23:00:00.000Z" },
      })),
      {
        title: "Zz backup check",
        result: { kind: "failed", text: "Disk full.", at: "2026-12-11T23:00:00.000Z" },
        consecutiveFailures: 3,
      },
    ],
    lastHeartbeat: { kind: "attention", text: "z".repeat(50_000), at: "2026-12-11T23:00:00.000Z" },
    nuko: Array.from({ length: 300 }, (_, n) => `nightly job ${n} ok`),
    rsiSummary: "r".repeat(50_000),
    pullRequests: null,
    projectPullRequests: {
      open: Array.from({ length: 400 }, (_, n) => pr(n)),
      total: 400,
      complete: true,
    },
    localWorkers: workers,
    peerLinks: Array.from({ length: 100 }, (_, n) => ({
      environmentId: `env:${n}`,
      label: `machine ${n}`,
      access: "full-access",
      expiresAt: null,
      expiryBucket: "ok" as const,
      lastError: null,
      fenced: false,
      unreachableSince: n === 99 ? "2026-12-11T20:00:00.000Z" : null,
    })),
  };

  const text = heartbeatRunText(snapshot);
  assert.isAtMost(text.length, HEARTBEAT_TEXT_MAX_CHARS);
  const runText = routineRunText({
    botName: "Nico",
    title: "Heartbeat",
    prompt: "c".repeat(2_400),
    builtIn: text,
  });
  assert.isBelow(runText.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  // The items a Bot must act on stay; the rest become "and N more" lines.
  assert.include(text, "- Local workers (1127;");
  assert.include(text, '"Waiting on an approval" (running, pending request;');
  // Within a status the newest worker comes first, so a new failure is never hidden by old ones.
  assert.include(text, '"New failure" (failed;');
  assert.include(text, "  - and 1107 more (1100 completed, 7 failed)");
  assert.include(text, '"Zz backup check": failed at');
  assert.include(text, "machine 99 (env:99): unreachable since");
  assert.include(text, "  - and 385 more");
  assert.include(text, "; and 185 more.");
  assert.notInclude(text, "Snapshot cut at");

  // Even a routine prompt at the limit cannot push a run's text over it.
  const huge = routineRunText({
    botName: "Nico",
    title: "Heartbeat",
    prompt: "c".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
    builtIn: text,
  });
  assert.isBelow(huge.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  assert.include(huge, "[Routine run, from Nuko]");
  // The heartbeat's own rules survive a prompt that fills the limit.
  assert.include(huge, "[Heartbeat, from Nuko]");

  // Quotes that expand past the limit are measured expanded, as the orchestrator does.
  const quotes = Array.from({ length: 400 }, (_, n) =>
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("env:here"),
      threadId: ThreadId.make(`thread:${n}`),
      messageId: MessageId.make(`message:${n}`),
      text: `quote ${n} ${"q".repeat(150)}`,
      start: 0,
      end: 160,
      prefix: "",
      suffix: "",
    }),
  ).join("\n");
  const quoted = routineRunText({ botName: "Nico", title: "Digest", prompt: quotes });
  assert.isBelow(quotes.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  assert.isAbove(
    expandAssistantCitationsForProvider(quotes).length,
    PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  );
  assert.isAtMost(
    expandAssistantCitationsForProvider(quoted).length,
    PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  );
  assert.include(quoted, "[Routine run, from Nuko]");
  // A long title full of quotes is shortened, and a quote-heavy prompt goes before the block.
  const quotedTitle = routineRunText({
    botName: "Nico",
    title: quotes,
    prompt: quotes.slice(0, 72_000),
    builtIn: text,
  });
  assert.isAtMost(
    expandAssistantCitationsForProvider(quotedTitle).length,
    PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  );
  assert.include(quotedTitle, "[Heartbeat, from Nuko]");
  assert.include(quotedTitle, "[Routine run, from Nuko]");
});
