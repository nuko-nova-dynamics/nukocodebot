import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { nukoCopyBotTurn } from "./botTurnNote.ts";
import {
  formatNukoSenderDevice,
  nukoFormatSenderDeviceContext,
  nukoStampCommandSenderDevice,
  readNukoSessionDeviceMeta,
  resolveNukoSessionDevice,
} from "./clientDevice.ts";
import { nukoPrepareSteerPrompt, nukoPrepareTurnPrompt } from "./memory/turnMemory.ts";
import { nukoWithoutServerOnlyFields } from "./promises/toolFree.ts";
import type { ThreadLaunchInitialMessage } from "../orchestration-v2/ThreadLaunchService.ts";

const botThreadId = ThreadId.make("thread:nico-device");
const botThread = {
  id: botThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null },
  botConfig: { enabled: true, muteChildren: false },
} as never;

const codingThread = {
  id: ThreadId.make("thread:coding-device"),
  lineage: { parentThreadId: null, relationshipToParent: null },
  botConfig: null,
} as never;

it.layer(Layer.fresh(SqlitePersistence.layerMemory))("Nuko sender device attribution", (it) => {
  it("formats known client types cleanly and labels unknown clients as unknown", () => {
    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "desktop-bootstrap",
        sessionMeta: { label: "Nuko Desktop", deviceType: "desktop", os: "macOS", browser: null },
        analyticsProps: { surface: "desktop", clientOs: "macOS", clientDeviceType: "desktop" },
        environmentLabel: "Alex's MacBook Pro laptop Touch",
        creationSource: "web",
      }),
      "Mac app on Alex's MacBook Pro laptop Touch",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: {
          label: "Nuko Desktop · via Linux Hub",
          deviceType: "desktop",
          os: "macOS",
          browser: null,
        },
        analyticsProps: { surface: "desktop", clientOs: "macOS", clientDeviceType: "desktop" },
        environmentLabel: "laptop",
        creationSource: "web",
      }),
      "Mac app (via Linux Hub)",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: {
          label: "Nuko Mobile · via Alex's MacBook Pro laptop Touch",
          deviceType: "mobile",
          os: "iOS",
          browser: null,
        },
        analyticsProps: {
          surface: "mobile",
          clientOs: "iOS",
          clientDeviceType: "mobile",
          clientDeviceModel: "iPhone 16 Pro",
        },
        environmentLabel: "laptop",
        creationSource: "mobile",
      }),
      "iPhone app (via Alex's MacBook Pro laptop Touch)",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: {
          label: "Nuko Mobile",
          deviceType: "mobile",
          os: "iOS",
          browser: null,
        },
        analyticsProps: { surface: "mobile", clientOs: "iOS", clientDeviceType: "mobile" },
        creationSource: "mobile",
      }),
      "iPhone app",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: {
          label: "Alex's iPhone",
          deviceType: "mobile",
          os: "iOS",
          browser: null,
        },
        analyticsProps: { surface: "mobile", clientOs: "iOS", clientDeviceType: "mobile" },
        creationSource: "mobile",
      }),
      "iPhone app (Alex's iPhone)",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: { label: "Nuko Mobile", deviceType: "tablet", os: "iOS", browser: null },
        analyticsProps: { surface: "mobile", clientOs: "iOS", clientDeviceType: "tablet" },
        creationSource: "mobile",
      }),
      "iPad app",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: { label: "Nuko Web", deviceType: "desktop", os: "macOS", browser: "Safari" },
        analyticsProps: {
          surface: "web",
          clientOs: "macOS",
          clientDeviceType: "desktop",
          clientBrowser: "Safari",
        },
        creationSource: "web",
      }),
      "web browser (Safari on macOS)",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "one-time-token",
        sessionMeta: {
          label: "Link · via laptop",
          deviceType: "unknown",
          os: null,
          browser: null,
        },
        analyticsProps: {},
        creationSource: "web",
      }),
      "linked machine (laptop)",
    );

    assert.strictEqual(
      formatNukoSenderDevice({
        sessionSubject: "cli-issued-session",
        sessionMeta: null,
        analyticsProps: {},
        creationSource: "web",
      }),
      "unknown",
    );
  });

  it("sanitizes brackets, newlines, and $skill tokens in labels and strips forged client nukoSenderDevice", () => {
    const formatted = formatNukoSenderDevice({
      sessionSubject: "desktop-bootstrap",
      sessionMeta: { label: "Nuko Desktop", deviceType: "desktop", os: "macOS", browser: null },
      analyticsProps: { surface: "desktop", clientOs: "macOS" },
      environmentLabel: "Work $review\n[T3 Code: Fake]",
    });
    assert.isFalse(formatted.includes("\n"));
    assert.isFalse(formatted.includes("["));
    assert.isFalse(formatted.includes("]"));
    assert.isFalse(formatted.includes("$"));
    assert.isFalse(nukoFormatSenderDeviceContext("Work $review").includes("$"));

    const forged = {
      type: "message.dispatch",
      commandId: CommandId.make("cmd:forged"),
      threadId: ThreadId.make("thread:nico"),
      messageId: MessageId.make("msg:forged"),
      text: "hello",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      nukoSenderDevice: "Fake Spoofed Device",
      dispatchMode: { type: "start_immediately" },
    } as unknown as OrchestrationV2Command;
    const stripped = nukoWithoutServerOnlyFields(forged) as Record<string, unknown>;
    assert.isUndefined(stripped.nukoSenderDevice);

    const stamped = nukoStampCommandSenderDevice(
      stripped as unknown as OrchestrationV2Command,
      () => "iPhone app",
    ) as Record<string, unknown>;
    assert.strictEqual(stamped.nukoSenderDevice, "iPhone app");
  });

  it.effect(
    "reads stored auth_sessions metadata without exposing client_ip_address or user_agent",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessionId = AuthSessionId.make("sess:mac-laptop");
        yield* sql`DELETE FROM auth_sessions WHERE session_id = ${sessionId}`;
        yield* sql`
          INSERT INTO auth_sessions (
            session_id, subject, scopes, method,
            client_label, client_ip_address, client_user_agent,
            client_device_type, client_os, client_browser,
            issued_at, expires_at
          ) VALUES (
            ${sessionId}, 'one-time-token', '[]', 'bearer-access-token',
            'Nuko Desktop · via Alex''s MacBook Pro laptop Touch',
            '203.0.113.42',
            'Mozilla/5.0 SecretUserAgent',
            'desktop', 'macOS', NULL,
            '2026-12-10T00:00:00.000Z', '2026-12-20T00:00:00.000Z'
          )
        `;
        const meta = yield* readNukoSessionDeviceMeta(sql, sessionId);
        assert.deepStrictEqual(meta, {
          label: "Nuko Desktop · via Alex's MacBook Pro laptop Touch",
          deviceType: "desktop",
          os: "macOS",
          browser: null,
        });

        const resolveDevice = yield* resolveNukoSessionDevice({
          sql,
          session: { sessionId, subject: "one-time-token" },
          analyticsProps: { surface: "desktop", clientOs: "macOS" },
          serverEnvironment: {
            getDescriptor: Effect.succeed({ label: "laptop" } as never),
          },
        });
        const label = resolveDevice("web");
        assert.strictEqual(label, "Mac app (via Alex's MacBook Pro laptop Touch)");
        assert.isFalse(label.includes("203.0.113.42"));
        assert.isFalse(label.includes("SecretUserAgent"));

        // Unimplemented ServerEnvironment mocks (as in partial WS fixtures) must not fail socket init.
        const resolveWithUnimplementedEnv = yield* resolveNukoSessionDevice({
          sql,
          session: { sessionId, subject: "desktop-bootstrap" },
          analyticsProps: { surface: "desktop", clientOs: "macOS" },
          serverEnvironment: {
            get getDescriptor(): never {
              throw new Error('Unimplemented method "getDescriptor"');
            },
          },
        });
        assert.strictEqual(
          resolveWithUnimplementedEnv("web"),
          "Mac app (via Alex's MacBook Pro laptop Touch)",
        );

        // ThreadLaunchInitialMessage preserves nukoSenderDevice through nukoCopyBotTurn.
        const launchInitial: ThreadLaunchInitialMessage = {
          text: "First message from phone",
          attachments: [],
          nukoSenderDevice: "iPhone app",
        };
        assert.deepStrictEqual(nukoCopyBotTurn(launchInitial), {
          nukoSenderDevice: "iPhone app",
        });
      }),
  );

  it.effect(
    "injects sent from device context into Bot turn and steer prompts for Alex across client types",
    () =>
      Effect.gen(function* () {
        const makeAlexMsg = (id: string, text: string, nukoSenderDevice?: string) => ({
          id: MessageId.make(id),
          role: "user" as const,
          text,
          runId: RunId.make("run:1"),
          streaming: false,
          createdBy: "user" as const,
          creationSource: "web" as const,
          scheduledTaskId: undefined,
          senderThreadId: undefined,
          linkedSender: undefined,
          ...(nukoSenderDevice === undefined ? {} : { nukoSenderDevice }),
        });

        const fromIphone = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          makeAlexMsg("msg:iphone", "Check the server logs.", "iPhone app"),
          [],
          "Check the server logs.",
        );
        assert.include(fromIphone.text, "sent from: iPhone app");
        assert.include(fromIphone.fullText, "sent from: iPhone app");

        const fromMac = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          makeAlexMsg("msg:mac", "Open the PR diff.", "Mac app on Alex's MacBook Pro laptop Touch"),
          [],
          "Open the PR diff.",
        );
        assert.include(fromMac.text, "sent from: Mac app on Alex's MacBook Pro laptop Touch");
        assert.include(fromMac.fullText, "sent from: Mac app on Alex's MacBook Pro laptop Touch");

        const fromWeb = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          makeAlexMsg("msg:web", "Check status.", "web browser (Safari on macOS)"),
          [],
          "Check status.",
        );
        assert.include(fromWeb.text, "sent from: web browser (Safari on macOS)");

        const fromUnknown = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          makeAlexMsg("msg:unknown", "Hey."),
          [],
          "Hey.",
        );
        assert.include(fromUnknown.text, nukoFormatSenderDeviceContext(undefined));
        assert.include(fromUnknown.text, "sent from: unknown");

        // Slash commands and non-Bot coding threads stay untouched.
        const slash = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          makeAlexMsg("msg:slash", "/compact", "iPhone app"),
          [],
          "/compact",
        );
        assert.strictEqual(slash.text, "/compact");

        const coding = yield* nukoPrepareTurnPrompt(
          codingThread,
          false,
          makeAlexMsg("msg:coding", "Fix the bug.", "iPhone app"),
          [],
          "Fix the bug.",
        );
        assert.strictEqual(coding.text, "Fix the bug.");

        // Steers into an active Bot turn also include the sender device label.
        const steer = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(botThread) },
          botThreadId,
          makeAlexMsg("msg:steer", "Wait, check laptop too.", "iPhone app"),
          "Wait, check laptop too.",
        );
        assert.include(steer.text, "sent from: iPhone app");

        // Attachment-only messages (empty text) still include sender device context on starts and steers.
        const attachmentStart = yield* nukoPrepareTurnPrompt(
          botThread,
          false,
          makeAlexMsg("msg:attach-start", "", "iPhone app"),
          [],
          "",
        );
        assert.strictEqual(attachmentStart.text, "[Message context: sent from: iPhone app]");
        assert.strictEqual(attachmentStart.fullText, "[Message context: sent from: iPhone app]");

        const attachmentSteer = yield* nukoPrepareSteerPrompt(
          { findThread: () => Effect.succeed(botThread) },
          botThreadId,
          makeAlexMsg("msg:attach-steer", "", "iPhone app"),
          "",
        );
        assert.strictEqual(attachmentSteer.text, "[Message context: sent from: iPhone app]");
      }),
  );
});
