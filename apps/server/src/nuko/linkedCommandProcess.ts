// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Node owns the process group (a job object on Windows) and deadline.
import * as NodeChildProcess from "node:child_process";
import * as NodeStringDecoder from "node:string_decoder";

import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";

import { windowsKillJob } from "../process/windowsJob.ts";
import { printsOnePasswordSecret } from "./credentialFloor.ts";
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
  "OP_SERVICE_ACCOUNT_TOKEN",
  "OP_CONNECT_TOKEN",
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

// RegExp.escape needs Node 24, and the server also runs on Node 22.
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export function makeCommandSecretMask(secrets: Readonly<Record<string, string>>) {
  const markers = new Map<string, string>();
  for (const [name, value] of Object.entries(secrets)) {
    const encoded = encodeURIComponent(value.toWellFormed());
    const base64 = Buffer.from(value).toString("base64");
    for (const form of [value, encoded, base64]) {
      markers.set(form, `[OP ${name}]`);
    }
  }
  const forms = [...markers.keys()].sort((a, b) => b.length - a.length);
  const pattern =
    forms.length === 0 ? undefined : new RegExp(forms.map(escapeRegExp).join("|"), "gu");

  return (text: string, from = 0) => {
    let start = from;
    const masked =
      pattern === undefined
        ? text
        : text.replace(pattern, (match: string, offset: number) => {
            const marker = markers.get(match)!;
            if (offset + match.length <= from) start += marker.length - match.length;
            else if (offset < from) start -= from - offset;
            return marker;
          });
    return { text: masked, start };
  };
}

const capture = (
  redact: ReturnType<typeof makeCommandSecretMask>,
  context: number,
  withheld: boolean,
) => {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let tail = "";
  let characters = 0;
  let privateKey = false;
  const append = (text: string) => {
    characters += text.length;
    const window = tail + text;
    // A key's body is plain base64 once its first line has scrolled away, so the stream is
    // withheld whole. Other secret values are masked where they stand.
    const discard = Math.max(0, window.length - OUTPUT_LIMIT - context);
    if (!privateKey && discard > 0 && startsPrivateKey(window.slice(0, discard + MASK_CONTEXT))) {
      const masked = redact(window, discard + MASK_CONTEXT);
      privateKey = startsPrivateKey(masked.text.slice(0, masked.start));
    }
    tail = window.slice(discard);
  };
  return {
    write: (chunk: Buffer) => append(decoder.write(chunk)),
    result: () => {
      append(decoder.end());
      const from = Math.max(0, tail.length - OUTPUT_LIMIT);
      const masked = redact(tail, from);
      const hide = privateKey || withheld || startsPrivateKey(masked.text);
      return {
        text: hide
          ? "[Credential text withheld]"
          : maskSecretsIn(masked.text, masked.start).text.toWellFormed(),
        characters,
        cut: !hide && characters > OUTPUT_LIMIT,
      };
    },
  };
};

const WINDOWS_COMMAND_EXIT =
  "$t3ok = $?; $t3code = $LASTEXITCODE; if ($t3ok) { exit 0 } elseif ($t3code) { exit $t3code } else { exit 1 }";

const spawnShell = (
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) => {
  if (platform !== "win32") {
    return NodeChildProcess.spawn("/bin/sh", ["-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  const script = [
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$ProgressPreference = 'SilentlyContinue'",
    command,
    WINDOWS_COMMAND_EXIT,
  ].join("\n");
  return NodeChildProcess.spawn(
    windowsPowerShellPath(env),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  );
};

export function runLinkedCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal,
  secrets: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
) {
  return new Promise<{
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    outputCharacters: number;
    note?: string;
  }>((resolve, reject) => {
    const child = spawnShell(
      command,
      cwd,
      { ...commandEnvironment(environment), ...secrets },
      platform,
    );
    const job =
      platform === "win32" && child.pid !== undefined ? windowsKillJob(child.pid) : undefined;
    if (platform === "win32" && child.pid !== undefined && job === undefined) {
      child.kill();
      reject(new Error("The command's process tree could not be put in a Windows job object."));
      return;
    }
    const withheld = printsOnePasswordSecret(command);
    const redact = makeCommandSecretMask(secrets);
    // Keep the longest possible encoding plus context for the existing shape masks.
    const context =
      MASK_CONTEXT +
      Math.max(0, ...Object.values(secrets).map((value) => Buffer.byteLength(value) * 3));
    const stdout = capture(redact, context, withheld);
    const stderr = capture(redact, context, withheld);
    child.stdout.on("data", stdout.write);
    child.stderr.on("data", stderr.write);
    let timedOut = false;
    let groupEnded = false;
    const killGroup = () => {
      if (groupEnded || child.pid === undefined) return;
      groupEnded = true;
      if (job !== undefined) {
        job.stop();
        return;
      }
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
