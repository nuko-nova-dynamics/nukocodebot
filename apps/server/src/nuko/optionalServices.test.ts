// oxlint-disable effecttsgo/node-builtin-import -- Builds a fake instabox CLI and sign-in in a temp folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { NUKO_OPTIONAL_SERVICES_WS_METHODS } from "@t3tools/contracts/nuko/optionalServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { afterEach } from "vite-plus/test";

import { NukoLoginPathCache } from "./loginPath.ts";
import { readGraphitiConfig, readHonchoConfig, readMemoryConfig } from "./memory/config.ts";
import {
  instaboxConfigured,
  nukoModelProxyConfigured,
  nukoOptionalServicesRpcHandlers,
  readNukoOptionalServices,
} from "./optionalServices.ts";

const folders: Array<string> = [];
afterEach(() => {
  for (const folder of folders.splice(0)) NodeFS.rmSync(folder, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-10T12:00:00Z");
const LATER = "2026-12-11T12:00:00Z";
const EARLIER = "2026-12-09T12:00:00Z";
const inSeconds = (seconds: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(NOW + seconds * 1000));

/** A sign-in the instabox CLI saved, as its `saveCredentials` writes it. */
const signIn = (fields: Record<string, string | undefined> = {}) =>
  JSON.stringify({
    server: "https://api.instabox.sh",
    accessToken: "access",
    accessExpiresAt: LATER,
    refreshToken: "refresh",
    refreshExpiresAt: LATER,
    ...fields,
  });

/** A home folder with an instabox CLI on `bin`, signed in with `credentials` when given. */
const fakeHome = (credentials?: string) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-optional-services-"));
  folders.push(home);
  const bin = NodePath.join(home, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.writeFileSync(NodePath.join(bin, "instabox"), "#!/bin/sh\n", { mode: 0o755 });
  if (credentials !== undefined) {
    NodeFS.mkdirSync(NodePath.join(home, ".config", "instabox"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, ".config", "instabox", "credentials.json"),
      credentials,
    );
  }
  return { home, bin };
};

describe("optional services status", () => {
  it("reads Not set up everywhere on a fresh install", () => {
    expect(readNukoOptionalServices({}, false, {})).toEqual({
      sharedMemory: false,
      onePassword: false,
      instabox: false,
      modelProxy: false,
    });
  });

  it("reads Set up when each service is configured, without sending the token", () => {
    const hindsight = readMemoryConfig({
      NUKO_HINDSIGHT_URL: "http://127.0.0.1:8888",
      NUKO_HINDSIGHT_SHARED_BANK: "shared",
    });
    const status = readNukoOptionalServices(
      { OP_SERVICE_ACCOUNT_TOKEN: "ops_dummy", ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" },
      true,
      { hindsight },
    );
    expect(status).toEqual({
      sharedMemory: true,
      onePassword: true,
      instabox: true,
      modelProxy: true,
    });
    expect(JSON.stringify(status)).not.toContain("ops_dummy");
    // Graphiti saves without banks.
    const graphiti = readGraphitiConfig({ NUKO_GRAPHITI_URL: "http://127.0.0.1:8002" });
    expect(readNukoOptionalServices({}, false, { graphiti }).sharedMemory).toBe(true);
    expect(
      readNukoOptionalServices({ OP_SERVICE_ACCOUNT_TOKEN: "  " }, false, {}).onePassword,
    ).toBe(false);
  });

  it("reads Needs setup when an engine is set but a Bot can't save to it", () => {
    const hindsightOnly = readMemoryConfig({ NUKO_HINDSIGHT_URL: "http://127.0.0.1:8888" });
    expect(readNukoOptionalServices({}, false, { hindsight: hindsightOnly })).toMatchObject({
      sharedMemory: false,
      sharedMemoryMissing: "banks",
    });
    // Graphiti alongside does not help: with Hindsight set, a save still needs its banks.
    const graphiti = readGraphitiConfig({ NUKO_GRAPHITI_URL: "http://127.0.0.1:8002" });
    expect(
      readNukoOptionalServices({}, false, { hindsight: hindsightOnly, graphiti })
        .sharedMemoryMissing,
    ).toBe("banks");
    for (const banks of [
      { NUKO_HINDSIGHT_BANK_PREFIX: "bot-" },
      { NUKO_HINDSIGHT_BOT_BANKS: JSON.stringify({ "thread:a": { own: "a" } }) },
    ]) {
      const hindsight = readMemoryConfig({ NUKO_HINDSIGHT_URL: "http://127.0.0.1:8888", ...banks });
      expect(readNukoOptionalServices({}, false, { hindsight }).sharedMemory).toBe(true);
    }
    // A prefix BotMemory refuses (whitespace makes no bank) leaves Bots outside the map nowhere
    // to save, even with a shared bank.
    for (const banks of [
      { NUKO_HINDSIGHT_BANK_PREFIX: "my bot-" },
      { NUKO_HINDSIGHT_BANK_PREFIX: "bots/", NUKO_HINDSIGHT_SHARED_BANK: "shared" },
    ]) {
      const hindsight = readMemoryConfig({ NUKO_HINDSIGHT_URL: "http://127.0.0.1:8888", ...banks });
      expect(readNukoOptionalServices({}, false, { hindsight })).toMatchObject({
        sharedMemory: false,
        sharedMemoryMissing: "banks",
      });
    }
    const honcho = readHonchoConfig({ NUKO_HONCHO_URL: "http://127.0.0.1:8000" });
    expect(readNukoOptionalServices({}, false, { honcho })).toMatchObject({
      sharedMemory: false,
      sharedMemoryMissing: "saver",
    });
  });

  it("counts instabox only when its CLI is found and its sign-in still works", () => {
    const check = (home: { home: string; bin: string }, env: NodeJS.ProcessEnv = {}) =>
      instaboxConfigured(home.bin, false, { HOME: home.home, ...env }, [], NOW);
    const signedIn = fakeHome(signIn());
    expect(check(signedIn)).toBe(true);
    expect(check(fakeHome())).toBe(false);
    expect(check(fakeHome(), { INSTABOX_API_KEY: "ibk_x" })).toBe(true);
    // An expired access token still works while the refresh token has not expired, as in the CLI.
    expect(check(fakeHome(signIn({ accessExpiresAt: EARLIER })))).toBe(true);
    expect(check(fakeHome(signIn({ accessExpiresAt: EARLIER, refreshExpiresAt: EARLIER })))).toBe(
      false,
    );
    // Saved for another server than the one the CLI talks to.
    expect(check(fakeHome(signIn({ server: "https://staging.instabox.sh" })))).toBe(false);
    expect(check(signedIn, { INSTABOX_SERVER: "https://staging.instabox.sh/" })).toBe(false);
    expect(check(fakeHome(signIn({ server: "https://api.instabox.sh/" })))).toBe(true);
    expect(check(fakeHome("not json"))).toBe(false);
    // An API key saved by `instabox login --agent` works on its own, for its server only.
    const agentKey = (server: string) => JSON.stringify({ server, apiKey: "ibk_agent" });
    expect(check(fakeHome(agentKey("https://api.instabox.sh")))).toBe(true);
    expect(check(fakeHome(agentKey("https://staging.instabox.sh")))).toBe(false);
    // The CLI takes an access token only with more than 60 seconds left.
    const noRefresh = { refreshToken: undefined, refreshExpiresAt: undefined };
    expect(check(fakeHome(signIn({ ...noRefresh, accessExpiresAt: inSeconds(30) })))).toBe(false);
    expect(check(fakeHome(signIn({ ...noRefresh, accessExpiresAt: inSeconds(61) })))).toBe(true);
    expect(check(fakeHome(signIn({ accessExpiresAt: inSeconds(30) })))).toBe(true);
    // No CLI: never set up, whatever sign-in is saved.
    expect(instaboxConfigured("", false, { HOME: signedIn.home }, [], NOW)).toBe(false);
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "re-reads the instabox sign-in on each Settings request",
    () => {
      const home = fakeHome();
      const get = nukoOptionalServicesRpcHandlers.pipe(
        Effect.flatMap((handlers) => handlers[NUKO_OPTIONAL_SERVICES_WS_METHODS.get]({})),
        Effect.provideService(HostProcess.Environment, { HOME: home.home, PATH: home.bin }),
        // The login PATH, read just now (TestClock starts at 0), so no login shell runs.
        Effect.provideService(NukoLoginPathCache, { value: { at: 0, path: home.bin } }),
      );
      return Effect.gen(function* () {
        expect((yield* get).instabox).toBe(false);
        // Signing in right after Settings first opened shows on the next open.
        NodeFS.mkdirSync(NodePath.join(home.home, ".config", "instabox"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(home.home, ".config", "instabox", "credentials.json"),
          signIn({ refreshToken: undefined, refreshExpiresAt: undefined }),
        );
        expect((yield* get).instabox).toBe(true);
      });
    },
  );

  it.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "reads instabox as not set up when its key file can't be read",
    () => {
      const home = fakeHome();
      const keyFile = NodePath.join(home.home, "instabox-api-key");
      // Passes the mode check (nothing for group or others), then reading it fails with EACCES.
      NodeFS.writeFileSync(keyFile, "ibk_x", { mode: 0o000 });
      expect(
        instaboxConfigured(
          home.bin,
          false,
          { HOME: home.home, NUKO_WORKER_KEY_FILE: keyFile },
          [],
          NOW,
        ),
      ).toBe(false);
    },
  );

  it("detects a model proxy from a provider base URL or a CLIProxyAPI hub", () => {
    const instance = (name: string, value: string, enabled = true) => ({
      [ProviderInstanceId.make("claude")]: {
        driver: "claudeAgent",
        enabled,
        environment: [{ name, value, sensitive: false }],
      },
    });
    const none = { providerInstances: {}, usageLimitSources: {} };
    expect(nukoModelProxyConfigured({}, none)).toBe(false);
    // Set in the server's environment, which every provider it starts inherits.
    expect(nukoModelProxyConfigured({ ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" }, none)).toBe(
      true,
    );
    expect(nukoModelProxyConfigured({ OPENAI_BASE_URL: "http://127.0.0.1:8317" }, none)).toBe(true);
    expect(nukoModelProxyConfigured({ ANTHROPIC_BASE_URL: " " }, undefined)).toBe(false);
    expect(
      nukoModelProxyConfigured({}, {
        ...none,
        providerInstances: instance("ANTHROPIC_BASE_URL", "http://127.0.0.1:8317"),
      } as never),
    ).toBe(true);
    expect(
      nukoModelProxyConfigured({}, {
        ...none,
        providerInstances: instance("ANTHROPIC_BASE_URL", "http://127.0.0.1:8317", false),
      } as never),
    ).toBe(false);
    expect(
      nukoModelProxyConfigured({}, {
        ...none,
        providerInstances: instance("CODEX_HOME", "/etc/codex"),
      } as never),
    ).toBe(false);
    expect(
      nukoModelProxyConfigured({}, {
        ...none,
        usageLimitSources: {
          hub: { kind: "cliproxy", url: "http://127.0.0.1:8317", managementKey: "", enabled: true },
        },
      } as never),
    ).toBe(true);
  });
});
