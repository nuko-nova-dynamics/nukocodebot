// oxlint-disable effecttsgo/node-builtin-import -- Writes a file Alex added on a card to the attachment store.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NukoBotDraft } from "@t3tools/contracts/nuko/botChat";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { beforeEach } from "vite-plus/test";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { setNukoOwner } from "../owner.ts";
import { make, NukoDraftMail } from "./draftMail.ts";

beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

const bot = ThreadId.make("bot-mail");

interface Seen {
  readonly url: string;
  readonly instruction: string | undefined;
  readonly body: Record<string, unknown> | null;
}

/** Behest as the test sets it: `/v1/me` lists two mailboxes, and `actions` answers each action. */
const world = (actions: (action: Record<string, unknown>) => Response) => {
  const seen: Array<Seen> = [];
  const respond = (request: HttpClientRequest.HttpClientRequest): Response => {
    if (request.url.endsWith("/v1/me")) {
      return Response.json({
        agent: { id: "agt_example0000000000" },
        mailboxes: [
          { id: "mb_outlook", address: "alex@acme.test", policy: { levels: { send: "ask" } } },
          { id: "mb_gmail", address: "alex@gmail.example", policy: { levels: { send: "allow" } } },
          { id: "mb_work", address: "alex@work.example", policy: { levels: { send: "deny" } } },
        ],
      });
    }
    const action = (seen.at(-1)?.body?.action ?? {}) as Record<string, unknown>;
    return actions(action);
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const raw = request.body._tag === "Uint8Array" ? request.body.body : null;
      seen.push({
        url: request.url,
        instruction: request.headers["x-postmaster-owner-instruction"],
        body:
          raw === null
            ? null
            : (JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>),
      });
      return HttpClientResponse.fromWeb(request, respond(request));
    }),
  );
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-draft-mail-test-" });
  const layer = Layer.effect(NukoDraftMail, make).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(
      Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({
          mcpServers: {
            behest: {
              transport: {
                type: "http",
                url: "https://atmybehest.com/mcp",
                headers: [{ name: "Authorization", value: "pm_agent_token" }],
              },
            },
          },
        } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        getOrCreateRandom: () => Effect.succeed(new Uint8Array(32).fill(7)),
      }),
    ),
    Layer.provideMerge(config),
    Layer.provide(NodeServices.layer),
  );
  return { seen, layer, actions: () => seen.filter((call) => call.url.endsWith("/v1/actions")) };
};

const draft: NukoBotDraft = {
  kind: "email",
  to: "management@acme-fitness.example",
  subject: "Re: Membership freeze",
  body: "Hi,\n\nPlease freeze my membership for December.\n\nAlex",
  mail: {
    from: { mailboxId: "mb_outlook", address: "alex@acme.test" },
    to: ["management@acme-fitness.example"],
    cc: ["Ana <ana@example.com>"],
    attachments: [
      { name: "note.txt", mimeType: "text/plain", file: { type: "nuko", attachmentId: "" } },
      { name: "form.pdf", file: { type: "behest-upload", uploadId: "uploads/a/b/form.pdf" } },
    ],
    context: {
      mode: "reply",
      threadId: "thr_9",
      messageId: "msg_pinned",
      from: "Elevation",
      subject: "Membership",
    },
  },
};

it.effect(
  "replies in one action to the pinned message, with Alex's fields and his signed Send",
  () => {
    const test = world(() =>
      Response.json({ status: "executed", result: { messageId: "msg_sent" } }),
    );
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const attachmentId = "pending-11111111-2222-4333-8444-555555555555-txt";
      NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(config.attachmentsDir, `${attachmentId}.txt`), "hello");
      const withFile: NukoBotDraft = {
        ...draft,
        mail: {
          ...draft.mail!,
          attachments: [
            { name: "note.txt", mimeType: "text/plain", file: { type: "nuko", attachmentId } },
            draft.mail!.attachments![1]!,
          ],
        },
      };
      const mail = yield* NukoDraftMail;
      const prepared = yield* mail.port.prepare(bot, "q-1", withFile);
      if (prepared.kind !== "ready") throw new Error("files not ready");
      // Preparing sends nothing.
      assert.deepStrictEqual(test.actions(), []);
      const sent = yield* mail.port.send(bot, "q-1", withFile, prepared.files);
      assert.deepStrictEqual(sent, { kind: "done", id: "msg_sent" });

      const [reply] = test.actions();
      assert.strictEqual(test.actions().length, 1);
      assert.deepStrictEqual(reply?.body, {
        taskId: "nuko-draft-card-q-1",
        action: {
          type: "reply",
          threadId: "thr_9",
          messageId: "msg_pinned",
          replyAll: false,
          quote: true,
          cc: ["Ana <ana@example.com>"],
          bcc: [],
          text: "Hi,\n\nPlease freeze my membership for December.\n\nAlex",
          attachments: [
            {
              filename: "note.txt",
              contentType: "text/plain",
              contentBase64: Buffer.from("hello").toString("base64"),
            },
            {
              filename: "form.pdf",
              contentType: "application/octet-stream",
              blobKey: "uploads/a/b/form.pdf",
            },
          ],
          signature: false,
        },
      });
      // Signed for this card's Send, for the agent the token signs in as.
      const claims = JSON.parse(
        Buffer.from(reply!.instruction!.split(".")[0]!, "base64url").toString(),
      ) as Record<string, unknown>;
      assert.strictEqual(claims.agentId, "agt_example0000000000");
      assert.strictEqual(claims.messageId, "nuko-draft-card:q-1");
      assert.include(String(claims.text), "Alex pressed Send");

      // A new email goes with send, from the mailbox Alex left.
      const fresh: NukoBotDraft = {
        ...draft,
        mail: {
          from: { mailboxId: "mb_gmail", address: "alex@gmail.example" },
          to: ["a@b.example"],
        },
      };
      yield* mail.port.send(bot, "q-2", fresh, []);
      assert.deepStrictEqual(test.actions()[1]?.body?.action, {
        type: "send",
        mailboxId: "mb_gmail",
        to: ["a@b.example"],
        cc: [],
        bcc: [],
        subject: "Re: Membership freeze",
        text: "Hi,\n\nPlease freeze my membership for December.\n\nAlex",
        attachments: [],
        signature: false,
      });
    }).pipe(Effect.provide(test.layer));
  },
);

it.effect("tells a plain no from no answer, so a send with no answer is never repeated", () => {
  let status = 409;
  const test = world(() =>
    status === 200
      ? Response.json({ status: "held", heldId: "hld_1", message: "Waits for the owner." })
      : Response.json({ error: { code: "conflict", message: "Not allowed." } }, { status }),
  );
  return Effect.gen(function* () {
    const mail = yield* NukoDraftMail;
    assert.deepStrictEqual(yield* mail.port.send(bot, "q-2", draft, []), {
      kind: "refused",
      reason: "Not allowed.",
    });
    status = 502;
    assert.strictEqual((yield* mail.port.send(bot, "q-2", draft, [])).kind, "unreachable");
    status = 200;
    assert.deepStrictEqual(yield* mail.port.send(bot, "q-2", draft, []), {
      kind: "held",
      heldId: "hld_1",
      reason: "Waits for the owner.",
    });
  }).pipe(Effect.provide(test.layer));
});

it.effect("pins a reply to the thread's latest message and whom Behest's reply goes to", () => {
  const test = world(() =>
    Response.json({
      status: "executed",
      result: {
        thread: { mailboxId: "mb_outlook", subject: "Membership" },
        messages: [
          { id: "msg_old", isDraft: false },
          {
            id: "msg_latest",
            isDraft: false,
            isSent: false,
            from: { name: "Acme Fitness", address: "hello@acme-fitness.example" },
            replyTo: [{ address: "management@acme-fitness.example" }],
            subject: "",
            date: Date.UTC(2026, 11, 9, 21, 12),
            snippet: "Reply to pause.",
          },
          { id: "msg_draft", isDraft: true },
        ],
      },
    }),
  );
  return Effect.gen(function* () {
    const mail = yield* NukoDraftMail;
    assert.deepStrictEqual(yield* mail.pinReply(bot, "thr_9"), {
      mailbox: { mailboxId: "mb_outlook", address: "alex@acme.test" },
      messageId: "msg_latest",
      to: ["management@acme-fitness.example"],
      from: "Acme Fitness <hello@acme-fitness.example>",
      subject: "Membership",
      sentAt: "2026-12-09T21:12:00.000Z",
      excerpt: "Reply to pause.",
    });
  }).pipe(Effect.provide(test.layer));
});

it.effect("offers only mailboxes the agent may send from, and checks a Bot's From", () => {
  const test = world(() => Response.json({}));
  return Effect.gen(function* () {
    const mail = yield* NukoDraftMail;
    const listed = yield* mail.mailboxes(bot);
    assert.deepStrictEqual(
      listed.mailboxes.map((mailbox) => mailbox.address),
      ["alex@acme.test", "alex@gmail.example"],
    );
    assert.deepStrictEqual(yield* mail.fromMailbox(bot, "mb_gmail"), {
      mailboxId: "mb_gmail",
      address: "alex@gmail.example",
    });
    const denied = yield* mail.fromMailbox(bot, "mb_work").pipe(Effect.flip);
    assert.include(denied, "cannot send from mailbox mb_work");
  }).pipe(Effect.provide(test.layer));
});
