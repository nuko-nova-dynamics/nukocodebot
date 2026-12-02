import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Stands in for the child's stdin pipe.
import * as NodeStream from "node:stream";

import {
  type OnePasswordRun,
  OnePasswordWriteError,
  type OnePasswordWriteFailure,
  runOp,
  writeOnePasswordItem,
} from "./linkedCommandOp.ts";
import { nukoSecretSaveFailure } from "./botTools/service.ts";

const VALUE = "sk-live-do-not-leak-0123456789";
const environment = {
  PATH: "/usr/bin",
  HOME: "/home/nico",
  OP_SERVICE_ACCOUNT_TOKEN: "ops_token",
  UNRELATED: "kept out",
};

interface Call {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin: string;
}

/** A fake `op` that answers the list, then the create, and records what each was given. */
const fakeOp = (
  list: Awaited<ReturnType<OnePasswordRun>>,
  create: Awaited<ReturnType<OnePasswordRun>> = { ok: true, stdout: `{"echo":"${VALUE}"}` },
) => {
  const calls: Call[] = [];
  const run: OnePasswordRun = async (args, options) => {
    calls.push({ args, env: options.env, stdin: options.stdin });
    return args.includes("list") ? list : create;
  };
  return { calls, run };
};

const failureOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof OnePasswordWriteError) return error;
    throw error;
  }
  throw new Error("The save succeeded.");
};

const save = (run: OnePasswordRun, env: NodeJS.ProcessEnv = environment) =>
  writeOnePasswordItem(
    { name: "LINEAR_TOKEN", value: VALUE, vault: "Agent Secrets" },
    env,
    new AbortController().signal,
    run,
  );

describe("writeOnePasswordItem", () => {
  it("sends the value only in the item template on stdin", async () => {
    const op = fakeOp({ ok: true, stdout: JSON.stringify([{ id: "a", title: "OTHER" }]) });
    await save(op.run);

    expect(op.calls.map((call) => call.args)).toEqual([
      ["--cache=false", "item", "list", "--vault", "Agent Secrets", "--format", "json"],
      ["--cache=false", "item", "create", "--vault", "Agent Secrets", "--format", "json", "-"],
    ]);
    expect(JSON.parse(op.calls[1]!.stdin)).toEqual({
      title: "LINEAR_TOKEN",
      category: "API_CREDENTIAL",
      fields: [{ id: "credential", type: "CONCEALED", label: "credential", value: VALUE }],
    });
    for (const call of op.calls) {
      expect(Object.keys(call.env).toSorted()).toEqual([
        "HOME",
        "OP_BIOMETRIC_UNLOCK_ENABLED",
        "OP_SERVICE_ACCOUNT_TOKEN",
        "PATH",
      ]);
      expect(JSON.stringify([call.args, call.env])).not.toContain(VALUE);
    }
    expect(op.calls[0]!.stdin).toBe("");
  });

  it.each<[string, NodeJS.ProcessEnv, Parameters<typeof fakeOp>, OnePasswordWriteFailure]>([
    ["no service account token", { PATH: "/usr/bin" }, [{ ok: true, stdout: "[]" }], "noAccess"],
    ["no CLI", environment, [{ ok: false, code: "ENOENT", killed: false }], "cliMissing"],
    ["an unreadable vault", environment, [{ ok: false, code: 1, killed: false }], "cantRead"],
    ["a list that is not JSON", environment, [{ ok: true, stdout: VALUE }], "cantRead"],
    [
      "a title already in the vault",
      environment,
      [{ ok: true, stdout: JSON.stringify([{ title: "LINEAR_TOKEN" }]) }],
      "exists",
    ],
    [
      "a refused create",
      environment,
      [
        { ok: true, stdout: "[]" },
        { ok: false, code: 1, killed: false },
      ],
      "cantWrite",
    ],
    [
      "a create past its deadline",
      environment,
      [
        { ok: true, stdout: "[]" },
        { ok: false, code: null, killed: true },
      ],
      "timedOut",
    ],
  ])("refuses with %s, in Nuko's words only", async (_case, env, answers, reason) => {
    const op = fakeOp(...answers);
    const error = await failureOf(save(op.run, env));
    expect(error.reason).toBe(reason);
    expect(error.message).not.toContain(VALUE);
    const words = nukoSecretSaveFailure(reason, "LINEAR_TOKEN");
    expect(words).toContain("LINEAR_TOKEN");
    expect(words).not.toContain(VALUE);
    if (reason === "exists") expect(op.calls).toHaveLength(1);
  });

  it("words each refusal so the user knows what to do", () => {
    expect(nukoSecretSaveFailure("noAccess", "X_KEY")).toMatch(/no 1Password access/);
    expect(nukoSecretSaveFailure("cliMissing", "X_KEY")).toMatch(/CLI isn't installed/);
    expect(nukoSecretSaveFailure("exists", "X_KEY")).toMatch(/already has an item named X_KEY/);
    expect(nukoSecretSaveFailure("cantWrite", "X_KEY")).toMatch(
      /can't add items to Agent Secrets\. It needs write access to that vault, which 1Password sets only when a service account is created/,
    );
  });

  it("fails a save in Nuko's words when op exits before reading the template", async () => {
    // The create exits at once, so writing its stdin fails with EPIPE.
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
    const error = await failureOf(save((args, options) => runOp(args, options, exitedAtOnce)));
    expect(error.reason).toBe("cantWrite");
  });

  it("lets only one of two saves of the same name at once create it", async () => {
    const titles: string[] = [];
    const run: OnePasswordRun = async (args, options) => {
      // Yields, so the other save's list runs in between unless saves wait their turn.
      await Promise.resolve();
      if (args.includes("list"))
        return { ok: true, stdout: JSON.stringify(titles.map((title) => ({ title }))) };
      titles.push((JSON.parse(options.stdin) as { title: string }).title);
      return { ok: true, stdout: "{}" };
    };
    const results = await Promise.allSettled([save(run), save(run)]);
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((result) => result.status === "rejected");
    expect(refused?.reason).toMatchObject({ reason: "exists" });
    expect(titles).toEqual(["LINEAR_TOKEN"]);
  });
});
