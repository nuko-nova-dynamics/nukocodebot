// oxlint-disable effecttsgo/node-builtin-import -- The CLI reads the field through stdout, with a deadline.
import * as NodeChildProcess from "node:child_process";

const MAX_VALUE_BYTES = 16_384;
export const isUsableValue = (value: string) =>
  !value.includes("\0") && Buffer.byteLength(value) <= MAX_VALUE_BYTES;
export const isLongEnough = (value: string) => Array.from(value).length >= 8;

export const hasOnePasswordAccess = (environment: NodeJS.ProcessEnv) =>
  Boolean(environment.OP_SERVICE_ACCOUNT_TOKEN?.trim());

/** The 1Password vault a Bot's secrets are read from and saved to: `NUKO_SECRETS_VAULT`. */
export const nukoSecretsVault = (environment: NodeJS.ProcessEnv) =>
  environment.NUKO_SECRETS_VAULT?.trim() || "Agent Secrets";

// oxlint-disable-next-line effecttsgo/extends-native-error -- The standalone Node proof shares this process code, and the caller maps the error into a typed Effect failure.
export class OnePasswordReadError extends Error {}

export async function readOnePasswordField(
  name: string,
  reference: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  if (!hasOnePasswordAccess(environment)) {
    throw new OnePasswordReadError("This Bot has no 1Password access.");
  }
  const value = await new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "op",
      ["--cache=false", "read", "--no-newline", reference],
      {
        env: {
          PATH: environment.PATH,
          HOME: environment.HOME,
          OP_SERVICE_ACCOUNT_TOKEN: environment.OP_SERVICE_ACCOUNT_TOKEN,
          OP_BIOMETRIC_UNLOCK_ENABLED: "false",
        },
        signal,
        timeout: 5_000,
        killSignal: "SIGKILL",
        maxBuffer: MAX_VALUE_BYTES,
        encoding: "utf8",
      },
      (error, stdout) => {
        if (error === null) {
          resolve(stdout);
        } else {
          // The CLI's error streams can hold credential material.
          const message =
            error.code === "ENOENT"
              ? "The 1Password CLI is unavailable here."
              : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
                ? `The 1Password secret for ${name} is too large.`
                : error.killed
                  ? `1Password timed out reading ${name}.`
                  : `1Password could not read the reference for ${name}. Check the reference and vault access.`;
          reject(new OnePasswordReadError(message));
        }
      },
    ).stdin?.end();
  });
  if (!isLongEnough(value)) {
    throw new OnePasswordReadError(
      `The 1Password secret for ${name} is too short to protect. It needs at least 8 characters.`,
    );
  }
  if (!isUsableValue(value)) {
    throw new OnePasswordReadError(
      `The 1Password secret for ${name} cannot be used as an environment variable.`,
    );
  }
  return value;
}

/** Why a save to the vault did not happen; the caller words it, since the CLI's text can hold the value. */
export type OnePasswordWriteFailure =
  | "noAccess"
  | "cliMissing"
  | "cantRead"
  | "exists"
  | "cantWrite"
  | "timedOut";

// oxlint-disable-next-line effecttsgo/extends-native-error -- Mapped into a typed Effect failure by the caller.
export class OnePasswordWriteError extends Error {
  readonly reason: OnePasswordWriteFailure;
  constructor(reason: OnePasswordWriteFailure) {
    super(reason);
    this.reason = reason;
  }
}

export type OnePasswordRun = (
  args: ReadonlyArray<string>,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly signal: AbortSignal;
    readonly stdin: string;
    readonly maxBuffer: number;
  },
) => Promise<
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly code: string | number | null; readonly killed: boolean }
>;

type ExecFile = (
  file: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
  callback: (error: NodeChildProcess.ExecFileException | null, stdout: string) => void,
) => Pick<NodeChildProcess.ChildProcess, "stdin">;

/** Runs `op` and never keeps its error streams, which can echo what it was given. */
export const runOp = (
  args: Parameters<OnePasswordRun>[0],
  options: Parameters<OnePasswordRun>[1],
  execFile: ExecFile = NodeChildProcess.execFile,
): ReturnType<OnePasswordRun> =>
  new Promise((resolve) => {
    // An `op` that exits before reading stdin makes the write fail with EPIPE.
    let stdinFailed = false;
    const child = execFile(
      "op",
      [...args],
      {
        env: options.env,
        signal: options.signal,
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: options.maxBuffer,
        encoding: "utf8",
      },
      (error, stdout) =>
        resolve(
          error === null && !stdinFailed
            ? { ok: true, stdout }
            : { ok: false, code: error?.code ?? null, killed: error?.killed === true },
        ),
    );
    child.stdin?.on("error", () => {
      stdinFailed = true;
    });
    child.stdin?.end(options.stdin);
  });

const VaultList = (text: string): ReadonlyArray<{ id?: unknown; name?: unknown }> | null => {
  try {
    const vaults: unknown = JSON.parse(text);
    return Array.isArray(vaults) ? vaults : null;
  } catch {
    return null;
  }
};

export async function whyUnreadable(
  input: { readonly name: string; readonly vault: string },
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  run: OnePasswordRun = runOp,
): Promise<string> {
  if (!hasOnePasswordAccess(environment)) return "this server has no 1Password token";
  const listed = await run(["--cache=false", "vault", "list", "--format", "json"], {
    env: opEnvironment(environment),
    signal,
    stdin: "",
    maxBuffer: 1024 * 1024,
  });
  if (!listed.ok) {
    const failure = runFailure(listed);
    if (failure === "cliMissing") return "the 1Password command (op) is not installed here";
    if (failure === "timedOut") return "1Password did not answer in time";
    return "1Password did not accept this server's token or could not be reached";
  }
  const vaults = VaultList(listed.stdout);
  if (vaults === null) return "1Password's answer could not be read";
  return vaults.some(({ id, name }) => id === input.vault || name === input.vault)
    ? `the vault ${input.vault} holds no usable secret named ${input.name}`
    : `this server's 1Password account can't see the vault ${input.vault}`;
}

const opEnvironment = (environment: NodeJS.ProcessEnv) => ({
  PATH: environment.PATH,
  HOME: environment.HOME,
  OP_SERVICE_ACCOUNT_TOKEN: environment.OP_SERVICE_ACCOUNT_TOKEN,
  OP_BIOMETRIC_UNLOCK_ENABLED: "false",
});

const runFailure = (result: { code: string | number | null; killed: boolean }) =>
  result.code === "ENOENT" ? "cliMissing" : result.killed ? "timedOut" : undefined;

/**
 * Saves `value` as a new API Credential item titled `name` in `vault`. The value travels only in
 * the item template on stdin: 1Password's docs warn that assignment statements in arguments are
 * logged and visible to other processes. A title already in the vault is refused, because reads
 * by `op://vault/title/field` fail once two items share it.
 */
export async function writeOnePasswordItem(
  input: { readonly name: string; readonly value: string; readonly vault: string },
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  run: OnePasswordRun = runOp,
) {
  if (!hasOnePasswordAccess(environment)) throw new OnePasswordWriteError("noAccess");
  // Two saves of one title at once would both pass the title check.
  return oneAtATime(`${input.vault}\n${input.name}`, () =>
    createUnlessTitled(input, environment, signal, run),
  );
}

const saving = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
  const running = (saving.get(key) ?? Promise.resolve()).then(task, task);
  const settled = running.catch(() => undefined);
  saving.set(key, settled);
  try {
    return await running;
  } finally {
    if (saving.get(key) === settled) saving.delete(key);
  }
}

async function createUnlessTitled(
  input: { readonly name: string; readonly value: string; readonly vault: string },
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  run: OnePasswordRun,
) {
  const env = opEnvironment(environment);
  // Item lists carry titles and ids, never field values.
  const listed = await run(
    ["--cache=false", "item", "list", "--vault", input.vault, "--format", "json"],
    { env, signal, stdin: "", maxBuffer: 8 * 1024 * 1024 },
  );
  if (!listed.ok) throw new OnePasswordWriteError(runFailure(listed) ?? "cantRead");
  let titles: ReadonlyArray<unknown>;
  try {
    const items: unknown = JSON.parse(listed.stdout);
    if (!Array.isArray(items)) throw new OnePasswordWriteError("cantRead");
    titles = items.map((item: unknown) =>
      item !== null && typeof item === "object" ? (item as { title?: unknown }).title : undefined,
    );
  } catch {
    throw new OnePasswordWriteError("cantRead");
  }
  if (titles.includes(input.name)) throw new OnePasswordWriteError("exists");
  const created = await run(
    ["--cache=false", "item", "create", "--vault", input.vault, "--format", "json", "-"],
    {
      env,
      signal,
      stdin: JSON.stringify({
        title: input.name,
        category: "API_CREDENTIAL",
        fields: [{ id: "credential", type: "CONCEALED", label: "credential", value: input.value }],
      }),
      maxBuffer: 1024 * 1024,
    },
  );
  if (!created.ok) throw new OnePasswordWriteError(runFailure(created) ?? "cantWrite");
}
