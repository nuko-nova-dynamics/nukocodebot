// oxlint-disable effecttsgo/node-builtin-import -- Runs the instabox CLI this device is signed in to.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import { nukoLoginPath } from "../loginPath.ts";

export class InstaboxError extends Schema.TaggedError<InstaboxError>()("NukoInstaboxError", {
  op: Schema.String,
  message: Schema.String,
  /** instabox's own error code, such as `not_found` or `spec_not_allowed`, when it gave one. */
  code: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface InstaboxBox {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly vcpus: number | null;
  readonly metadata: Readonly<Record<string, string>>;
  readonly createdAt: string | null;
  /** Memory in MiB; absent when the answer has none. */
  readonly memMib?: number | null;
  /** The persistent disk in GiB; absent when the answer has none. */
  readonly diskGib?: number | null;
  /** When the box's current run started; null while it is not running. */
  readonly runStartedAt?: string | null;
  /** instabox's last change to the box, such as its pause. */
  readonly updatedAt?: string | null;
}

export interface InstaboxCreateInput {
  readonly name: string;
  readonly snapshot: string;
  /** Sent as `--idempotency-key`: a retry with the same key and flags creates nothing more. */
  readonly idempotencyKey: string;
  readonly autoSuspend: string;
  readonly metadata: Readonly<Record<string, string>>;
}

/** The instabox operations Nuko's box controller uses. Tests replace it. */
export interface InstaboxClientShape {
  readonly create: (input: InstaboxCreateInput) => Effect.Effect<InstaboxBox, InstaboxError>;
  /** The box, or null when instabox has none by that id or name. */
  readonly get: (idOrName: string) => Effect.Effect<InstaboxBox | null, InstaboxError>;
  /** Boxes whose metadata has every pair (`ls --meta`), filtered by instabox. */
  readonly list: (
    meta: Readonly<Record<string, string>>,
  ) => Effect.Effect<ReadonlyArray<InstaboxBox>, InstaboxError>;
  /** A new size, stopping and starting the box (`resize --restart`). */
  readonly resize: (
    id: string,
    size: { readonly vcpus: number; readonly memMib: number },
  ) => Effect.Effect<void, InstaboxError>;
  /** Publishes a port and answers its public URL. */
  readonly publishPort: (
    id: string,
    port: number,
    name: string,
  ) => Effect.Effect<string, InstaboxError>;
  /**
   * Runs a command on the box over `instabox ssh`. Never `exec`: instabox keeps exec output, and a
   * pairing code must not be kept anywhere. Callers go through `runOnBox` (boxShell.ts). `stderr`
   * holds both the command's and instabox's own, such as a dropped connection.
   */
  readonly ssh: (
    id: string,
    command: string,
    timeoutMs?: number,
  ) => Effect.Effect<
    { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
    InstaboxError
  >;
  /** Deletes a box by id. */
  readonly remove: (id: string) => Effect.Effect<void, InstaboxError>;
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");

const parseBox = (value: unknown): InstaboxBox | null => {
  const box = record(value);
  const id = text(box.id);
  if (id === "") return null;
  const metadata: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record(box.metadata)))
    if (typeof entry === "string") metadata[key] = entry;
  const spec = record(box.spec);
  const number = (value: unknown) => (typeof value === "number" ? value : null);
  return {
    id,
    name: text(box.name),
    state: text(box.state) || "unknown",
    vcpus: number(box.vcpus ?? spec.vcpus),
    metadata,
    createdAt: text(box.createdAt) || null,
    memMib: number(box.memMiB ?? spec.memMiB),
    diskGib: number(spec.persistentDiskGiB ?? record(box.storage).sizeGiB),
    runStartedAt: text(box.runStartedAt) || null,
    updatedAt: text(box.updatedAt) || null,
  };
};

/** Long opaque strings (keys, tokens, codes) never reach a log or an error message. */
export const redact = (value: string) =>
  value
    .replace(/:\/\/[^/@\s]+@/g, "://<redacted>@")
    .replace(/[A-Za-z0-9_-]{24,}/g, "<redacted>")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-3)
    .join(" ")
    .slice(0, 400);

/** What a box tool says on a machine without a usable instabox CLI. */
export const INSTABOX_NOT_SET_UP = "instabox is not set up on this machine";

/** instabox's `{ "error": { "code", "message" } }`, or its last stderr line. */
export const failureOf = (stdout: string, stderr: string) => {
  try {
    const error = record(record(JSON.parse(stdout)).error);
    const code = text(error.code);
    if (code === "not_logged_in")
      return {
        code,
        message: `${INSTABOX_NOT_SET_UP}: its CLI is not signed in (instabox login).`,
      };
    if (code !== "") return { code, message: redact(text(error.message) || code) };
  } catch {}
  return { code: undefined, message: redact(stderr || stdout) || "instabox failed" };
};

const HOME = NodeOS.homedir();

const SYSTEM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

interface Lookup {
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly systemDirs: ReadonlyArray<string>;
}

/** Where the fleet script finds the CLI: an override, PATH, then pnpm's usual folders. */
const instaboxCandidates = (path: string, windows: boolean, { env, home, systemDirs }: Lookup) => {
  const dirs = [
    ...path.split(NodePath.delimiter),
    NodePath.join(home, ".local", "bin"),
    NodePath.join(home, ".local", "share", "pnpm"),
    NodePath.join(home, ".local", "share", "pnpm", "bin"),
    NodePath.join(home, "Library", "pnpm"),
    NodePath.join(home, "Library", "pnpm", "bin"),
    ...systemDirs,
    ...(env.LOCALAPPDATA === undefined
      ? []
      : [NodePath.join(env.LOCALAPPDATA, "pnpm"), NodePath.join(env.LOCALAPPDATA, "pnpm", "bin")]),
  ].filter((dir) => dir !== "");
  return [
    ...(env.NUKO_WORKER_INSTABOX === undefined ? [] : [env.NUKO_WORKER_INSTABOX]),
    ...dirs.map((dir) => NodePath.join(dir, windows ? "instabox.cmd" : "instabox")),
  ];
};

const isFile = (path: string) => {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * A device whose CLI is not signed in reads a workspace API key from this file (mode 600), as the
 * fleet script does; it goes to instabox only, as `INSTABOX_API_KEY`.
 */
const keyFile = (env: NodeJS.ProcessEnv, home: string) =>
  env.NUKO_WORKER_KEY_FILE ?? NodePath.join(home, ".config", "nuko-worker", "instabox-api-key");

interface Resolved {
  readonly command: string;
  readonly prefix: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}

export const resolveCli = (
  path: string,
  windows: boolean,
  lookup: Lookup = { env: process.env, home: HOME, systemDirs: SYSTEM_DIRS },
): Resolved | { readonly error: InstaboxError } => {
  const { env, home } = lookup;
  const found = instaboxCandidates(path, windows, lookup).find(isFile);
  if (found === undefined)
    return {
      error: new InstaboxError({
        op: "find",
        message: `${INSTABOX_NOT_SET_UP}: install its CLI (pnpm add -g instabox), then sign in.`,
      }),
    };
  let command = found;
  let prefix: ReadonlyArray<string> = [];
  // Node runs a pnpm .cmd shim only through cmd.exe and its quoting; run its .mjs instead.
  if (windows && found.toLowerCase().endsWith(".cmd")) {
    const match = /"%~dp0\\([^"]*instabox\.mjs)"/i.exec(NodeFS.readFileSync(found, "utf8"));
    if (match?.[1] === undefined)
      return {
        error: new InstaboxError({
          op: "find",
          message: `Cannot read the instabox shim ${found}.`,
        }),
      };
    command = process.execPath;
    prefix = [NodePath.resolve(NodePath.dirname(found), match[1])];
  }
  const childEnv: NodeJS.ProcessEnv = { ...env, PATH: path, INSTABOX_NO_UPDATE_CHECK: "1" };
  const file = keyFile(env, home);
  if (childEnv.INSTABOX_API_KEY === undefined && isFile(file)) {
    if (!windows && (NodeFS.statSync(file).mode & 0o077) !== 0)
      return { error: new InstaboxError({ op: "find", message: `${file} must be mode 600.` }) };
    childEnv.INSTABOX_API_KEY = NodeFS.readFileSync(file, "utf8").trim();
  }
  return { command, prefix, env: childEnv };
};

const run = (op: string, args: ReadonlyArray<string>, timeoutMs: number) =>
  Effect.all([
    nukoLoginPath().pipe(Effect.orElseSucceed(() => process.env.PATH ?? "")),
    HostProcess.Platform,
  ]).pipe(
    Effect.flatMap(([path, platform]) => {
      const cli = resolveCli(path, platform === "win32");
      if ("error" in cli) return Effect.fail(cli.error);
      return Effect.callback<
        { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
        InstaboxError
      >((resume) => {
        const child = NodeChildProcess.execFile(
          cli.command,
          [...cli.prefix, ...args],
          { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: cli.env, windowsHide: true },
          (error, stdout, stderr) => {
            const exitCode =
              error === null ? 0 : typeof error.code === "number" ? error.code : null;
            if (exitCode === null)
              return resume(
                Effect.fail(
                  new InstaboxError({
                    op,
                    message: error?.killed === true ? "instabox timed out" : redact(String(error)),
                  }),
                ),
              );
            resume(Effect.succeed({ exitCode, stdout: String(stdout), stderr: String(stderr) }));
          },
        );
        child.stdin?.end();
        // A caller that gives up stops instabox too.
        return Effect.sync(() => {
          if (child.exitCode === null) child.kill();
        });
      });
    }),
  );

const json = (op: string, args: ReadonlyArray<string>, timeoutMs: number) =>
  run(op, [...args, "--json"], timeoutMs).pipe(
    Effect.flatMap(({ exitCode, stdout, stderr }) => {
      if (exitCode !== 0)
        return Effect.fail(new InstaboxError({ op, ...failureOf(stdout, stderr) }));
      return decodeJson(stdout).pipe(
        Effect.mapError(
          (cause) =>
            new InstaboxError({ op, message: "instabox answered in an unexpected shape", cause }),
        ),
      );
    }),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const MINUTE = 60_000;

const requireBox = (op: string) => (value: unknown) => {
  const box = parseBox(value);
  return box === null
    ? Effect.fail(new InstaboxError({ op, message: "instabox answered without a box" }))
    : Effect.succeed(box);
};

/** The device's signed-in instabox CLI. */
const cliInstaboxClient: InstaboxClientShape = {
  create: (input) =>
    json(
      "create",
      [
        "create",
        "--snapshot",
        input.snapshot,
        "--name",
        input.name,
        "--idempotency-key",
        input.idempotencyKey,
        "--auto-suspend",
        input.autoSuspend,
        "--secrets",
        "all",
        "--secret-env",
        "NUKO_WORKER_OP_TOKEN",
        "--ready-timeout",
        "8m",
        ...Object.entries(input.metadata).flatMap(([key, value]) => ["--meta", `${key}=${value}`]),
      ],
      10 * MINUTE,
    ).pipe(Effect.flatMap(requireBox("create"))),
  get: (idOrName) =>
    json("get", ["get", idOrName], MINUTE).pipe(
      Effect.flatMap(requireBox("get")),
      Effect.catchIf(
        (error) => error.code === "not_found",
        () => Effect.succeed(null),
      ),
    ),
  list: (meta) =>
    json(
      "ls",
      ["ls", ...Object.entries(meta).flatMap(([key, value]) => ["--meta", `${key}=${value}`])],
      MINUTE,
    ).pipe(
      Effect.map((value) =>
        (Array.isArray(value) ? value : []).flatMap((entry) => parseBox(entry) ?? []),
      ),
    ),
  resize: (id, size) =>
    json(
      "resize",
      ["resize", id, "--vcpus", String(size.vcpus), "--mem-mib", String(size.memMib), "--restart"],
      6 * MINUTE,
    ).pipe(Effect.asVoid),
  publishPort: (id, port, name) =>
    json("port publish", ["port", "publish", id, String(port), "--name", name], MINUTE).pipe(
      Effect.flatMap((value) => {
        const url = text(record(value).url);
        return url.startsWith("https://")
          ? Effect.succeed(url.replace(/\/+$/, ""))
          : Effect.fail(new InstaboxError({ op: "port publish", message: "no URL in the answer" }));
      }),
    ),
  ssh: (id, command, timeoutMs = 2 * MINUTE) =>
    run("ssh", ["ssh", id, "--no-paste", "--", command], timeoutMs),
  remove: (id) =>
    json("rm", ["rm", "--yes", id], 3 * MINUTE).pipe(
      Effect.asVoid,
      // Already gone is what a delete wants.
      Effect.catchIf(
        (error) => error.code === "not_found",
        () => Effect.void,
      ),
    ),
};

/** The instabox CLI on the login PATH. Tests replace it. */
export const InstaboxClient = Context.Reference<InstaboxClientShape>(
  "t3/nuko/boxes/InstaboxClient",
  { defaultValue: () => cliInstaboxClient },
);
