// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Node owns the process group and deadline.
import * as NodeChildProcess from "node:child_process";
import * as NodeStringDecoder from "node:string_decoder";

import { maskSecretsIn, startsPrivateKey } from "./memory/secrets.ts";

const OUTPUT_LIMIT = 20_000;
const HALF_OUTPUT_LIMIT = OUTPUT_LIMIT / 2;
const PROVIDER_CREDENTIALS = new Set([
  "ACCESS_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "KIRO_API_KEY",
  "META_API_KEY",
  "OPENCODE_API_KEY",
  "OPENAI_API_KEY",
  "T3_MCP_BEARER_TOKEN",
  "XAI_API_KEY",
]);

const commandEnvironment = (environment: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([name]) =>
        !name.startsWith("NUKO_") && !name.startsWith("T3CODE_") && !PROVIDER_CREDENTIALS.has(name),
    ),
  );

// Kept before the returned tail, so a token that starts just before it is still seen whole.
const MASK_CONTEXT = 2_000;

/** A command line for the record, with any secret value in it masked. */
export const maskCommandText = (text: string) =>
  startsPrivateKey(text) ? "[Credential text withheld]" : maskSecretsIn(text).text;

const capture = () => {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let tail = "";
  let characters = 0;
  let privateKey = false;
  const append = (text: string) => {
    characters += text.length;
    const window = tail + text;
    // A key's body is plain base64 once its first line has scrolled away, so the stream is
    // withheld whole. Other secret values are masked where they stand.
    privateKey ||= startsPrivateKey(window);
    tail = window.slice(-(OUTPUT_LIMIT + MASK_CONTEXT));
  };
  return {
    write: (chunk: Buffer) => append(decoder.write(chunk)),
    result: () => {
      append(decoder.end());
      const from = Math.max(0, tail.length - OUTPUT_LIMIT);
      return {
        text: privateKey
          ? "[Credential text withheld]"
          : maskSecretsIn(tail, from, tail.length).text.toWellFormed(),
        characters,
        cut: !privateKey && characters > OUTPUT_LIMIT,
      };
    },
  };
};

export function runLinkedCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  return new Promise<{
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    outputCharacters: number;
    note?: string;
  }>((resolve, reject) => {
    const child = NodeChildProcess.spawn("/bin/sh", ["-c", command], {
      cwd,
      env: commandEnvironment(environment),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout = capture();
    const stderr = capture();
    child.stdout.on("data", stdout.write);
    child.stderr.on("data", stderr.write);
    let timedOut = false;
    let groupEnded = false;
    const killGroup = () => {
      if (groupEnded || child.pid === undefined) return;
      groupEnded = true;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
      }
    };
    const stop = () => {
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const abort = () => stop();
    const cleanup = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) stop();
    child.once("exit", killGroup);
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (exitCode) => {
      cleanup();
      const out = stdout.result();
      const err = stderr.result();
      const outputCharacters = out.characters + err.characters;
      const stdoutLimit = OUTPUT_LIMIT - Math.min(HALF_OUTPUT_LIMIT, err.text.length);
      const stderrLimit = OUTPUT_LIMIT - Math.min(HALF_OUTPUT_LIMIT, out.text.length);
      const clipped =
        out.text.length > stdoutLimit || err.text.length > stderrLimit || out.cut || err.cut;
      resolve({
        exitCode,
        timedOut,
        stdout: out.text.slice(-stdoutLimit).toWellFormed(),
        stderr: err.text.slice(-stderrLimit).toWellFormed(),
        outputCharacters,
        ...(clipped
          ? {
              note: "Output cut to the end of each stream. Each stream can use the other’s unused space.",
            }
          : {}),
      });
    });
  });
}
