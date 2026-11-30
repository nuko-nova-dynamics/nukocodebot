// @effect-diagnostics nodeBuiltinImport:off - The CLI reads the field through stdout, with a deadline.
import * as NodeChildProcess from "node:child_process";

const MAX_VALUE_BYTES = 16_384;
export const isUsableValue = (value: string) =>
  !value.includes("\0") && Buffer.byteLength(value) <= MAX_VALUE_BYTES;
export const isLongEnough = (value: string) => Array.from(value).length >= 8;

export const hasOnePasswordAccess = (environment: NodeJS.ProcessEnv) =>
  Boolean(environment.OP_SERVICE_ACCOUNT_TOKEN?.trim());

// @effect-diagnostics-next-line extendsNativeError:off - The standalone Node proof shares this process code, and the caller maps the error into a typed Effect failure.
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
