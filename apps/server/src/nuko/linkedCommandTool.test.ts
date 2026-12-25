import { it as effectIt } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stands in for the child's stdin pipe.
import * as NodeStream from "node:stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Sqlite from "@t3tools/shared/nodeSqliteClient";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it, vi } from "vite-plus/test";

import * as Mcp from "../mcp/McpInvocationContext.ts";
import { nukoSecretSaveFailure } from "./botTools/service.ts";
import { LINKED_COMMAND, linkedBotCallRefusal } from "./linkedCommandAuthorization.ts";
import {
  type OnePasswordRun,
  OnePasswordWriteError,
  type OnePasswordWriteFailure,
  runOp,
  writeOnePasswordItem,
} from "./linkedCommandOp.ts";
import { nukoPeerRunHandler } from "./linkedCommandTool.ts";
import { NukoLoginPathCache } from "./loginPath.ts";

const home = EnvironmentId.make("home");
const bot = ThreadId.make("bot-1");
const client = {
  sessionId: "link",
  label: "Home",
  linked: true,
  peerEnvironmentId: home,
  access: "full-access",
  senderThread: { environmentId: home, threadId: bot, title: "Bot", nukoBotTurn: { bot: "Bot" } },
} as const;
const scope: Mcp.McpInvocationScope = {
  client,
  thread: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "link",
  environmentId: EnvironmentId.make("destination"),
};

describe("linked command authorization", () => {
  it("requires an authenticated full-access forwarded Bot within ceiling", () => {
    expect(linkedBotCallRefusal(scope, LINKED_COMMAND)).toBeUndefined();
    expect(
      linkedBotCallRefusal({ ...scope, client: { ...client, access: "auto" } }, LINKED_COMMAND),
    ).toContain("full-access");
    expect(
      linkedBotCallRefusal(
        { ...scope, client: { ...client, senderThread: undefined } },
        LINKED_COMMAND,
      ),
    ).toContain("forwarded Bot");
    const narrowed = {
      ...client,
      narrowedTo: { runtimeMode: "auto", interactionMode: "default" },
    } as const;
    expect(linkedBotCallRefusal({ ...scope, client: narrowed }, LINKED_COMMAND)).toContain(
      "Start a worker",
    );
    expect(
      linkedBotCallRefusal({ ...scope, runtimeModeCeiling: "auto" }, LINKED_COMMAND),
    ).toContain("Start a worker");
  });
});

const started = vi.hoisted(() => [] as Array<NodeJS.ProcessEnv>);
const commands = vi.hoisted(() => [] as Array<string>);
vi.mock(import("./linkedCommandProcess.ts"), async (original) => ({
  ...(await original()),
  runLinkedCommand: (command, _cwd, _timeout, environment) => {
    commands.push(command);
    started.push(environment);
    return Promise.resolve({
      exitCode: 7,
      timedOut: false,
      stdout: "done",
      stderr: "",
      outputCharacters: 4,
    });
  },
}));

effectIt.layer(Sqlite.layer({ filename: ":memory:" }))("linked command audit", (it) => {
  it.effect("records origin, cwd and exit code with a secret value masked", () =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const result = yield* nukoPeerRunHandler({
        command: "echo api_key=abcdef123456",
        cwd: "/work",
      }).pipe(
        Effect.provideService(Mcp.McpInvocationContext, scope),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin", NUKO_KEY: "x" }),
        Effect.provideService(NukoLoginPathCache, {
          value: { at: 0, path: "/opt/login/bin:/usr/bin" },
        }),
        Effect.provide(Path.layer),
      );
      expect(result.exitCode).toBe(7);
      expect(started.at(-1)).toEqual({ PATH: "/opt/login/bin:/usr/bin", NUKO_KEY: "x" });
      const rows = yield* db`
        SELECT home_environment_id, bot_thread_id, command, cwd, exit_code
        FROM nuko_linked_command_runs
      `;
      expect(rows).toEqual([
        {
          home_environment_id: "home",
          bot_thread_id: "bot-1",
          command: "echo [secret withheld]",
          cwd: "/work",
          exit_code: 7,
        },
      ]);
    }),
  );
});

effectIt.layer(Sqlite.layer({ filename: ":memory:" }))("linked command line breaks", (it) => {
  it.effect("reach the shell as plain newlines", () =>
    Effect.gen(function* () {
      yield* nukoPeerRunHandler({ command: "echo a\r\necho b\recho c\necho d", cwd: "/work" }).pipe(
        Effect.provideService(Mcp.McpInvocationContext, scope),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
        Effect.provideService(NukoLoginPathCache, { value: { at: 0, path: "/usr/bin" } }),
        Effect.provide(Path.layer),
      );
      expect(commands.at(-1)).toBe("echo a\necho b\necho c\necho d");
    }),
  );
});

describe("writeOnePasswordItem", () => {
  const VALUE = "sk-live-do-not-leak-0123456789";
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/nico",
    OP_SERVICE_ACCOUNT_TOKEN: "ops_token",
    UNRELATED: "kept out",
  };
  const save = (run: OnePasswordRun, processEnv: NodeJS.ProcessEnv = env) =>
    writeOnePasswordItem(
      { name: "LINEAR_TOKEN", value: VALUE, vault: "Agent Secrets" },
      processEnv,
      new AbortController().signal,
      run,
    );

  it("sends secret values only via stdin, strips unrelated env, and never leaks values in errors", async () => {
    const calls: Array<{ args: ReadonlyArray<string>; env: NodeJS.ProcessEnv; stdin: string }> = [];
    const run: OnePasswordRun = async (args, options) => {
      calls.push({ args, env: options.env, stdin: options.stdin });
      return args.includes("list")
        ? { ok: true, stdout: JSON.stringify([{ id: "a", title: "OTHER" }]) }
        : { ok: true, stdout: `{"echo":"${VALUE}"}` };
    };
    await save(run);
    expect(JSON.parse(calls[1]!.stdin)).toEqual({
      title: "LINEAR_TOKEN",
      category: "API_CREDENTIAL",
      fields: [{ id: "credential", type: "CONCEALED", label: "credential", value: VALUE }],
    });
    for (const call of calls) {
      expect(Object.keys(call.env).toSorted()).toEqual([
        "HOME",
        "OP_BIOMETRIC_UNLOCK_ENABLED",
        "OP_SERVICE_ACCOUNT_TOKEN",
        "PATH",
      ]);
      expect(JSON.stringify([call.args, call.env])).not.toContain(VALUE);
    }

    const cases: ReadonlyArray<
      readonly [
        NodeJS.ProcessEnv,
        Awaited<ReturnType<OnePasswordRun>>,
        Awaited<ReturnType<OnePasswordRun>>,
        OnePasswordWriteFailure,
      ]
    > = [
      [{ PATH: "/usr/bin" }, { ok: true, stdout: "[]" }, { ok: true, stdout: "{}" }, "noAccess"],
      [env, { ok: false, code: "ENOENT", killed: false }, { ok: true, stdout: "{}" }, "cliMissing"],
      [env, { ok: true, stdout: VALUE }, { ok: true, stdout: "{}" }, "cantRead"],
      [
        env,
        { ok: true, stdout: JSON.stringify([{ title: "LINEAR_TOKEN" }]) },
        { ok: true, stdout: "{}" },
        "exists",
      ],
      [env, { ok: true, stdout: "[]" }, { ok: false, code: 1, killed: false }, "cantWrite"],
      [env, { ok: true, stdout: "[]" }, { ok: false, code: null, killed: true }, "timedOut"],
    ];
    for (const [caseEnv, listRes, createRes, reason] of cases) {
      const error = await save(
        async (args) => (args.includes("list") ? listRes : createRes),
        caseEnv,
      ).catch((err) => err);
      expect(error).toBeInstanceOf(OnePasswordWriteError);
      expect((error as OnePasswordWriteError).reason).toBe(reason);
      expect((error as OnePasswordWriteError).message).not.toContain(VALUE);
      expect(nukoSecretSaveFailure(reason, "LINEAR_TOKEN")).not.toContain(VALUE);
    }
  });

  it("serializes concurrent creates of the same secret name so only one succeeds", async () => {
    const titles: string[] = [];
    const run: OnePasswordRun = async (args, options) => {
      await Promise.resolve();
      if (args.includes("list"))
        return { ok: true, stdout: JSON.stringify(titles.map((title) => ({ title }))) };
      titles.push((JSON.parse(options.stdin) as { title: string }).title);
      return { ok: true, stdout: "{}" };
    };
    const results = await Promise.allSettled([save(run), save(run)]);
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({
      reason: "exists",
    });
    expect(titles).toEqual(["LINEAR_TOKEN"]);
  });

  it("fails a save in Nuko's words when op exits before reading the template", async () => {
    const exitedAtOnce = ((
      _file: string,
      args: ReadonlyArray<string>,
      _options: unknown,
      callback: (error: null, stdout: string) => void,
    ) => {
      const stdin = new NodeStream.Writable({
        write: (_chunk, _encoding, done) =>
          done(
            args.includes("create")
              ? Object.assign(new Error("write EPIPE"), { code: "EPIPE" })
              : null,
          ),
      });
      setImmediate(() => callback(null, args.includes("list") ? "[]" : ""));
      return { stdin };
    }) as unknown as Parameters<typeof runOp>[2];
    const error = await save((args, options) => runOp(args, options, exitedAtOnce)).catch(
      (err) => err,
    );
    expect(error).toBeInstanceOf(OnePasswordWriteError);
    expect((error as OnePasswordWriteError).reason).toBe("cantWrite");
  });
});
