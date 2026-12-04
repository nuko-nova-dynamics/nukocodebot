// @effect-diagnostics nodeBuiltinImport:off - Real files in a temporary home folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { PeerForwarding } from "../../peer/PeerForwarding.ts";
import { nukoForwardBotTurn } from "../botTurnNote.ts";
import {
  FILE_READ_MAX_BYTES,
  FOLDER_SCAN_MAX_ENTRIES,
  IMAGE_READ_MAX_BYTES,
  nukoBotFileRead,
} from "./tool.ts";

const botId = ThreadId.make("bot-nico");
const home = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-file-read-")),
);
const stateDir = NodePath.join(home, "custom-data");
const secretsDir = NodePath.join(stateDir, "secrets");
afterAll(() => NodeFS.rmSync(home, { recursive: true, force: true }));
const write = (relative: string, content: string | Uint8Array) => {
  const path = NodePath.join(home, relative);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
  return path;
};

const services = (forwarding?: PeerForwarding["Service"]) =>
  Layer.mergeAll(
    Layer.mock(BotService.BotService)({ isBot: (threadId) => Effect.succeed(threadId === botId) }),
    Layer.mock(ServerConfig.ServerConfig)({ secretsDir, stateDir } as never),
    forwarding === undefined ? Layer.empty : Layer.succeed(PeerForwarding, forwarding),
  );

const bot = (threadId = botId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-home"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "file-read-test",
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "provider-bot",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    bot: true,
  },
});

const peer = (
  fields: { access?: "full-access" | "auto"; note?: string | undefined } = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-mac"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "file-read-peer-test",
  thread: undefined,
  client: {
    sessionId: "linked-session",
    label: "hermes-home",
    access: fields.access ?? "full-access",
    linked: true,
    peerEnvironmentId: EnvironmentId.make("env-home"),
    senderThread: {
      threadId: botId,
      title: "Nico",
      environmentId: EnvironmentId.make("env-home"),
      ...("note" in fields
        ? fields.note === undefined
          ? {}
          : { nukoBotTurnNote: fields.note }
        : { nukoBotTurnNote: "Bot turn" }),
    },
  },
});

const run = (
  scope: McpInvocationContext.McpInvocationScope,
  input: Parameters<typeof nukoBotFileRead>[0],
  forwarding?: PeerForwarding["Service"],
) =>
  nukoBotFileRead(input).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provide(services(forwarding)),
  );

const refusal = (
  scope: McpInvocationContext.McpInvocationScope,
  input: Parameters<typeof nukoBotFileRead>[0],
  forwarding?: PeerForwarding["Service"],
) => run(scope, input, forwarding).pipe(Effect.flip);

/** A linked server that answers the call the way the receiving side does. */
const forwardingTo = (receiving: McpInvocationContext.McpInvocationScope) =>
  ({
    call: (
      _scope: unknown,
      _tool: unknown,
      _environmentId: unknown,
      params: { environmentId?: unknown },
    ) => {
      const { environmentId: _target, ...args } = params;
      return run(receiving, args as never);
    },
  }) as unknown as PeerForwarding["Service"];

it.effect("reads a large file on its own machine in parts that join to the whole file", () =>
  Effect.gen(function* () {
    const lines = Array.from(
      { length: 1500 },
      (_, index) => `Line ${index}: the audit found ñ and 😀 here.`,
    );
    const content = lines.join("\n");
    write("reports/audit.md", content);
    const parts: Array<string> = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const part: Effect.Success<ReturnType<typeof run>> = yield* run(bot(), {
        path: "~/reports/audit.md",
        offset,
      });
      if (part.kind !== "file") throw new Error("expected a file");
      expect(part.size).toBe(Buffer.byteLength(content));
      expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(FILE_READ_MAX_BYTES);
      parts.push(part.text);
      offset = part.nextOffset;
    }
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.join("")).toBe(content);
  }),
);

it.effect("lists a folder with each entry's kind and size", () =>
  Effect.gen(function* () {
    write("listing/a.txt", "hello");
    write("listing/.env", "A=1");
    NodeFS.mkdirSync(NodePath.join(home, "listing/sub"), { recursive: true });
    const part = yield* run(bot(), { path: NodePath.join(home, "listing") });
    expect(part).toEqual({
      kind: "folder",
      path: NodePath.join(home, "listing"),
      entryCount: 3,
      offset: 0,
      entries: [
        { name: ".env", kind: "file", size: 3, refused: true },
        { name: "a.txt", kind: "file", size: 5 },
        { name: "sub", kind: "folder" },
      ],
    });
  }),
);

it.effect("forwards a linked read, and the full-access link's server reads it", () =>
  Effect.gen(function* () {
    write("linked/report.md", "Summary: all good.");
    const part = yield* run(
      bot(),
      { path: "~/linked/report.md", environmentId: EnvironmentId.make("env-mac") },
      forwardingTo(peer()),
    );
    expect(part).toMatchObject({ kind: "file", text: "Summary: all good." });
  }),
);

it.effect("marks a forwarded call from a Bot so the linked server can tell", () =>
  Effect.gen(function* () {
    const sent = yield* nukoForwardBotTurn(
      {} as never,
      { id: botId, title: "Nico", lineage: { parentThreadId: null }, botConfig: { enabled: true } },
      "t3_bot_file_read",
    );
    expect("nukoBotTurnNote" in sent && sent.nukoBotTurnNote).toBeTruthy();
  }),
);

it.effect("refuses a linked read without a full-access link and mode", () =>
  Effect.gen(function* () {
    write("linked/report.md", "Summary");
    const error = yield* refusal(peer({ access: "auto" }), { path: "~/linked/report.md" });
    expect(error.code).toBe("capability_denied");
    expect(error.message).toBe("Reading files on a linked machine requires a full-access link.");
    const capped = yield* refusal(
      { ...peer(), runtimeModeCeiling: "auto" },
      { path: "~/linked/report.md" },
    );
    expect(capped.message).toContain("at its current mode. Start a worker thread instead.");
  }),
);

it.effect("refuses a caller that is not a Bot or a Bot's forwarded call", () =>
  Effect.gen(function* () {
    write("linked/report.md", "Summary");
    const forwardedByThread = yield* refusal(peer({ note: undefined }), {
      path: "~/linked/report.md",
    });
    expect(forwardedByThread.message).toBe(
      "Reading files on a linked machine requires a forwarded Bot call.",
    );
    const plainThread = yield* refusal(bot(ThreadId.make("worker")), {
      path: "~/linked/report.md",
    });
    expect(plainThread.code).toBe("capability_denied");
  }),
);

it.effect("refuses each class of credential store, also through a symlink", () =>
  Effect.gen(function* () {
    const refused = [
      write(".ssh/id_ed25519", "key"),
      write("certs/server.pem", "key"),
      write("apple/AuthKey.p8", "key"),
      write("tls/site.key", "key"),
      write("app/.env", "A=1"),
      write("app/.env.local", "A=1"),
      write("etc/service.env", "A=1"),
      write("Mixed/.SSH/id_ed25519", "key"),
      write("Mixed/app/.ENV", "A=1"),
      write("Mixed/etc/Service.env", "A=1"),
      write("Mixed/certs/Server.PEM", "key"),
      write(".nuko/memory/graphiti.env", "GRAPHITI_API_KEY=x"),
      write(".nuko/memory/falkordb/falkordb.conf", "requirepass x"),
      write(".codex/auth.json", "{}"),
      write(".netrc", "machine x"),
      write(".npmrc", "//registry"),
      write("Library/Keychains/login.keychain-db", "k"),
      write(".nuko/keys/push.p8", "k"),
      write(".nuko/userdata/secrets/token", "k"),
      write(".t3/userdata/secrets/token", "k"),
      write(".nuko/userdata/server-browser/profiles/bot-1/Default/Cookies", "c"),
      write(".t3/userdata/server-browser/profiles/default/Default/Cookies", "c"),
      write("custom-data/secrets/token", "k"),
      write("custom-data/server-browser/profiles/default/Default/Cookies", "c"),
      write("custom-data/server-browser/profiles/default/Default/Login Data", "c"),
      write("custom-data/server-browser/profiles/default/Local State", "c"),
      write("Library/Application Support/Google/Chrome/Default/Cookies", "c"),
      write(".mozilla/firefox/profile/logins.json", "c"),
    ];
    for (const path of refused) {
      const error = yield* refusal(bot(), { path });
      expect(error.code, path).toBe("capability_denied");
      expect(error.message, path).toContain("A Bot never reads credentials");
    }
    NodeFS.symlinkSync(NodePath.join(home, ".ssh/id_ed25519"), NodePath.join(home, "innocent.txt"));
    const linked = yield* refusal(bot(), { path: "~/innocent.txt" });
    expect(linked.message).toContain("A Bot never reads credentials");

    // A relocated browser profile symlinked outside server-browser is refused even when accessed by its relocated path.
    const relocatedDir = NodePath.join(home, "relocated-profile");
    NodeFS.mkdirSync(NodePath.join(relocatedDir, "Default"), { recursive: true });
    const relocatedCookies = NodePath.join(relocatedDir, "Default", "Cookies");
    NodeFS.writeFileSync(relocatedCookies, "c");
    const profilesDir = NodePath.join(stateDir, "server-browser", "profiles");
    NodeFS.mkdirSync(profilesDir, { recursive: true });
    NodeFS.symlinkSync(relocatedDir, NodePath.join(profilesDir, "relocated-bot"));
    const relocatedRefused = yield* refusal(bot(), { path: relocatedCookies });
    expect(relocatedRefused.code).toBe("capability_denied");
    expect(relocatedRefused.message).toContain("A Bot never reads credentials");
  }),
);

it.effect("masks a credential in the text it returns", () =>
  Effect.gen(function* () {
    write("notes/deploy.md", "Deploy with token ghp_abcdefghijklmnop1234567890 then wait.\n");
    const part = yield* run(bot(), { path: "~/notes/deploy.md" });
    expect(part).toMatchObject({
      kind: "file",
      text: "Deploy with token [secret withheld] then wait.\n",
      maskedSecrets: 1,
    });
  }),
);

it.effect("returns a line that only names credential files and commands", () =>
  Effect.gen(function* () {
    const text = "The key is in ~/.ssh/id_ed25519.\nRun cat ~/.aws/credentials and check .env.\n";
    write("notes/audit.md", text);
    const part = yield* run(bot(), { path: "~/notes/audit.md" });
    expect(part).toMatchObject({ kind: "file", text });
    expect(part).not.toHaveProperty("maskedSecrets");
  }),
);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

it.effect("refuses a binary file that is not an image with its size and type", () =>
  Effect.gen(function* () {
    write("docs/report.pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 0]));
    const error = yield* refusal(bot(), { path: "~/docs/report.pdf" });
    expect(error.message).toContain("is not text (PDF document, 6 bytes)");
  }),
);

it.effect("returns a PNG, JPEG, WebP or GIF file whole, as an image", () =>
  Effect.gen(function* () {
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0]);
    const images = [
      ["shot.png", PNG, "image/png"],
      ["shot.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0]), "image/jpeg"],
      ["shot.webp", webp, "image/webp"],
      ["shot.gif", new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]), "image/gif"],
    ] as const;
    for (const [name, bytes, mimeType] of images) {
      const path = write(`images/${name}`, bytes);
      const part = yield* run(bot(), { path: `~/images/${name}`, offset: 3 });
      expect(part).toEqual({
        kind: "image",
        path,
        size: bytes.length,
        mimeType,
        data: Buffer.from(bytes).toString("base64"),
      });
    }
  }),
);

it.effect("reads a text file that starts like a GIF or WebP as text, with its secrets masked", () =>
  Effect.gen(function* () {
    for (const [name, start] of [
      ["gif-notes.md", "GIF89a format notes"],
      ["webp-notes.md", "RIFF1234WEBP notes"],
    ] as const) {
      const text = `${start}: token ghp_abcdefghijklmnop1234567890\n`;
      write(`notes/${name}`, text);
      const part = yield* run(bot(), { path: `~/notes/${name}` });
      expect(part).toMatchObject({
        kind: "file",
        text: `${start}: token [secret withheld]\n`,
        maskedSecrets: 1,
      });
    }
  }),
);

it.effect("returns an image from a linked machine", () =>
  Effect.gen(function* () {
    write("linked/screen.png", PNG);
    const part = yield* run(
      bot(),
      { path: "~/linked/screen.png", environmentId: EnvironmentId.make("env-mac") },
      forwardingTo(peer()),
    );
    expect(part).toMatchObject({ kind: "image", mimeType: "image/png", size: PNG.length });
  }),
);

it.effect("refuses an image over the limit with its size", () =>
  Effect.gen(function* () {
    const big = new Uint8Array(IMAGE_READ_MAX_BYTES + 1);
    big.set(PNG);
    write("images/huge.png", big);
    const error = yield* refusal(bot(), { path: "~/images/huge.png" });
    expect(error.code).toBe("capability_denied");
    expect(error.message).toContain("PNG image of 3,750,001 bytes, over the 3,750,000-byte limit");
    expect(error.message).toContain("Take a smaller capture");
  }),
);

it.effect("refuses an image inside a credential folder", () =>
  Effect.gen(function* () {
    write(".ssh/screen.png", PNG);
    const error = yield* refusal(bot(), { path: "~/.ssh/screen.png" });
    expect(error.message).toContain("A Bot never reads credentials");
  }),
);

it.effect("passes on an older linked Nuko's refusal of an image", () =>
  Effect.gen(function* () {
    const message =
      "/Users/julio/screen.png is not text (PNG image, 10 bytes), so it is not returned.";
    const older = {
      call: () => Effect.fail(new OrchestratorMcpFailure({ code: "capability_denied", message })),
    } as unknown as PeerForwarding["Service"];
    const error = yield* refusal(
      bot(),
      { path: "~/screen.png", environmentId: EnvironmentId.make("env-mac") },
      older,
    );
    expect(error.message).toBe(message);
  }),
);

it.effect("tells the Bot in plain words when the linked Nuko is too old", () =>
  Effect.gen(function* () {
    const older = {
      call: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Tool 't3_bot_file_read' not found",
          }),
        ),
    } as unknown as PeerForwarding["Service"];
    const error = yield* refusal(
      bot(),
      { path: "~/report.md", environmentId: EnvironmentId.make("env-mac") },
      older,
    );
    expect(error.message).toContain("Nuko is too old to read files. Start a worker there");
  }),
);

/** Every part of `path` from `offset`, following nextOffset, each checked to move forward. */
const allParts = (path: string, offset = 0, limit?: number) =>
  Effect.gen(function* () {
    const parts: Array<string> = [];
    let at: number | undefined = offset;
    while (at !== undefined) {
      const part: Effect.Success<ReturnType<typeof run>> = yield* run(bot(), {
        path,
        offset: at,
        ...(limit === undefined ? {} : { limit }),
      });
      if (part.kind !== "file") throw new Error("expected a file");
      if (part.nextOffset !== undefined) expect(part.nextOffset).toBeGreaterThan(at);
      parts.push(part.text);
      at = part.nextOffset;
    }
    return parts;
  });

it.effect(
  "masks a key block and a token that cross a part's edge, or start before its offset",
  () =>
    Effect.gen(function* () {
      const filler = Array.from(
        { length: 640 },
        (_, index) => `filler line ${index} of the report`,
      );
      const body = Array.from(
        { length: 40 },
        (_, index) => `KEYBODY${index}QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo`,
      );
      const key = ["-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----"].join("\n");
      const keyFile = write("edges/key.md", `${filler.join("\n")}\n${key}\nafter the key\n`);
      const keyStart = NodeFS.readFileSync(keyFile, "utf8").indexOf("-----BEGIN");
      expect(keyStart).toBeLessThan(FILE_READ_MAX_BYTES);
      expect(keyStart + key.length).toBeGreaterThan(FILE_READ_MAX_BYTES);
      const keyParts = yield* allParts(keyFile);
      expect(keyParts.length).toBe(2);
      expect(keyParts.join("")).not.toContain("KEYBODY");
      expect(keyParts.join("")).toContain("after the key");
      const inside = NodeFS.readFileSync(keyFile, "utf8").indexOf("KEYBODY20");
      expect((yield* allParts(keyFile, inside)).join("")).not.toContain("KEYBODY");

      const token = `ghp_${"A".repeat(30)}TAILTOKEN`;
      const tokenFile = write(
        "edges/token.md",
        `${"x".repeat(FILE_READ_MAX_BYTES - 10)} ${token} end`,
      );
      const tokenParts = yield* allParts(tokenFile);
      expect(tokenParts.length).toBe(2);
      expect(tokenParts[0]).toMatch(/\[secret withheld\]$/u);
      expect(tokenParts[1]).toMatch(/^\[secret withheld\] end$/u);
      expect(tokenParts.join("")).not.toMatch(/ghp_|TAILTOKEN|AAAA/u);
    }),
);

it.effect("moves forward on every part, even at the smallest limit and inside a character", () =>
  Effect.gen(function* () {
    const content = "😀é".repeat(20);
    const path = write("edges/emoji.txt", content);
    expect((yield* allParts(path, 0, 4)).join("")).toBe(content);
    expect((yield* allParts(path, 1, 4)).join("")).toBe(content.slice(2));
  }),
);

it.effect("refuses a pipe at once instead of waiting on it", () =>
  Effect.gen(function* () {
    const pipe = NodePath.join(home, "edges/pipe");
    NodeFS.mkdirSync(NodePath.dirname(pipe), { recursive: true });
    NodeChildProcess.execFileSync("mkfifo", [pipe]);
    const error = yield* refusal(bot(), { path: pipe });
    expect(error.message).toContain("is not a file or a folder");
  }),
);

it.effect("stops listing a huge folder at the scan cap and says so", () =>
  Effect.gen(function* () {
    const folder = NodePath.join(home, "huge");
    NodeFS.mkdirSync(folder, { recursive: true });
    for (let index = 0; index <= FOLDER_SCAN_MAX_ENTRIES; index++)
      NodeFS.writeFileSync(NodePath.join(folder, `f${index}`), "");
    const part = yield* run(bot(), { path: folder });
    expect(part).toMatchObject({
      kind: "folder",
      entryCount: FOLDER_SCAN_MAX_ENTRIES,
      truncated: true,
    });
  }),
);
