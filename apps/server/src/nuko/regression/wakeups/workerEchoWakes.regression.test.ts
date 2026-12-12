/**
 * Protected regression tests: a worker reply that only echoes the Bot's own message never wakes it.
 */
import { expect, it } from "@effect/vitest";
import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as Sqlite from "../../../persistence/Sqlite.ts";
import {
  isReplyEchoOfStarter,
  nukoWorkerReplyFields,
  replyNeedsBot,
  stripEchoedStarterText,
} from "../../workerReplies.ts";
import { TS, makeRun, makeLinkedScope } from "../../workerReplies.testkit.ts";

const starter = [
  "From Nico: Please check the build status and reply NEEDS BOT: if blocked.",
  "Can you confirm whether the staging deploy finished?",
].join("\n");

// Regression for #645: https://github.com/nuko-nova-dynamics/nuko/pull/645
it("#645 ignores replies that only echo or quote the Bot's own starter message", () => {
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
    isReplyEchoOfStarter("Run `echo $DEPLOYMENT_REGION` now", "Run `echo $deployment_region` now"),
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

// Regression for #645: https://github.com/nuko-nova-dynamics/nuko/pull/645
it.effect(
  "#645 drops pure echo runs in nukoWorkerReplyFields so they never wake the watching Bot",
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
