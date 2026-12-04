// @effect-diagnostics nodeBuiltinImport:off - Bounded reads at a byte offset, which FileSystem has no call for.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { EnvironmentId, OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";

import * as BotService from "../../bots/BotService.ts";
import * as ServerConfig from "../../config.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { linkedEnvironmentsOff, PeerForwarding, remoteTarget } from "../../peer/PeerForwarding.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { maskSecretsIn } from "../memory/secrets.ts";
import { LINKED_FILE_READ, linkedBotCallRefusal } from "../linkedCommandAuthorization.ts";
import { readOpenedDirectoryPage, verifyOpenedFdPath } from "../fileProbe.ts";
import { refusedPathReason } from "./refusedPaths.ts";
import { resolveServerProtectedFolders } from "./serverProtectedFolders.ts";

/**
 * One call's text: the cut a worker's thread items already get, about 5,000 tokens, so a Bot's
 * context takes several parts in a turn and a 450 KB report takes about 23 calls.
 */
export const FILE_READ_MAX_BYTES = 20_000;
const FOLDER_READ_MAX_ENTRIES = 500;
/** A folder is read this far and no further, so one page never costs a huge folder's scan. */
export const FOLDER_SCAN_MAX_ENTRIES = 10_000;
const SNIFF_BYTES = 8_192;
/**
 * The largest image returned: its base64 (5,000,000 characters) stays under the 5 MB a model API
 * takes per image, and the whole JSON answer of a forwarded call stays one plain HTTP response.
 */
export const IMAGE_READ_MAX_BYTES = 3_750_000;
/** Text read around a part, so a secret or key block that crosses its edge is still found. */
const MASK_CONTEXT_BYTES = 16_384;
/** The widest UTF-8 character, so a part always advances by at least one. */
const MIN_LIMIT_BYTES = 4;

const Parameters = Schema.Struct({
  path: TrimmedNonEmptyString.annotate({ description: "Absolute, or starting with ~." }),
  environmentId: Schema.optional(
    EnvironmentId.annotate({ description: "A linked machine. Omit for this one." }),
  ),
  offset: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Where to start: nextOffset from the previous part.",
    }),
  ),
  limit: Schema.optional(
    Schema.Int.check(
      Schema.isBetween({ minimum: MIN_LIMIT_BYTES, maximum: FILE_READ_MAX_BYTES }),
    ).annotate({
      description: `Bytes to read, at most ${FILE_READ_MAX_BYTES}.`,
    }),
  ),
});
type Parameters = typeof Parameters.Type;

const Entry = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["file", "folder", "link", "other"]),
  size: Schema.optional(Schema.Number),
  refused: Schema.optional(Schema.Literal(true)),
});

const FilePart = Schema.Struct({
  kind: Schema.Literal("file"),
  path: Schema.String,
  size: Schema.Number,
  offset: Schema.Number,
  text: Schema.String,
  nextOffset: Schema.optional(Schema.Number),
  maskedSecrets: Schema.optional(Schema.Number),
});

const FolderPart = Schema.Struct({
  kind: Schema.Literal("folder"),
  path: Schema.String,
  entryCount: Schema.Number,
  offset: Schema.Number,
  entries: Schema.Array(Entry),
  nextOffset: Schema.optional(Schema.Number),
  truncated: Schema.optional(Schema.Literal(true)),
});

const ImagePart = Schema.Struct({
  kind: Schema.Literal("image"),
  path: Schema.String,
  size: Schema.Number,
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  /** The bytes in base64; a Bot sees them as the image, not in this field. */
  data: Schema.optionalKey(Schema.String),
});
type ImagePart = typeof ImagePart.Type;

const enabledHere = () => {
  if (McpInvocationContext.hiddenFromNonBots()) return true;
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  // A linked server forwards a Bot's call; the handler decides whether it may read.
  return scope?.thread === undefined && scope?.client?.linked === true;
};

/** Listed to Bots; a linked server's call reaches it too, and every check runs here. */
export const NukoBotFileRead = Tool.make("t3_bot_file_read", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BotService.BotService,
    ServerConfig.ServerConfig,
  ],
  description:
    "Read a text file or image, or list a folder, on this machine or a linked one, in parts: pass nextOffset as offset for the next part. Credential files are refused; secrets in text are masked.",
  parameters: Parameters,
  success: Schema.Union([FilePart, FolderPart, ImagePart]),
})
  .annotate(Tool.Title, "Read a file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, enabledHere);

const failure = (message: string, code: OrchestratorMcpFailure["code"] = "invalid_request") =>
  new OrchestratorMcpFailure({ code, message });

const errnoOf = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

const fsFailure = (shown: string) => (cause: unknown) => {
  const code = errnoOf(cause);
  return failure(
    code === "ENOENT" || code === "ENOTDIR"
      ? `Nothing is at ${shown}.`
      : code === "EACCES" || code === "EPERM"
        ? `This machine's user may not read ${shown}.`
        : `${shown} could not be read (${code ?? "unknown error"}).`,
  );
};

const fs = <A>(shown: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: fsFailure(shown) });

const IMAGES: ReadonlyArray<readonly [ReadonlyArray<number | undefined>, ImagePart["mimeType"]]> = [
  [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/png"],
  [[0xff, 0xd8, 0xff], "image/jpeg"],
  [[0x47, 0x49, 0x46, 0x38], "image/gif"],
  // RIFF, a length, then WEBP.
  [
    [0x52, 0x49, 0x46, 0x46, undefined, undefined, undefined, undefined, 0x57, 0x45, 0x42, 0x50],
    "image/webp",
  ],
];

const imageType = (head: Uint8Array) =>
  IMAGES.find(([bytes]) =>
    bytes.every((byte, index) => byte === undefined || head[index] === byte),
  )?.[1];

const IMAGE_NAMES: Record<ImagePart["mimeType"], string> = {
  "image/png": "PNG image",
  "image/jpeg": "JPEG image",
  "image/gif": "GIF image",
  "image/webp": "WebP image",
};

const MAGIC: ReadonlyArray<readonly [ReadonlyArray<number>, string]> = [
  [[0x25, 0x50, 0x44, 0x46], "PDF document"],
  [[0x50, 0x4b, 0x03, 0x04], "ZIP archive or Office document"],
  [[0x1f, 0x8b], "gzip archive"],
  [[0x53, 0x51, 0x4c, 0x69, 0x74, 0x65], "SQLite database"],
  [[0x7f, 0x45, 0x4c, 0x46], "ELF program"],
  [[0xcf, 0xfa, 0xed, 0xfe], "Mach-O program"],
];

const binaryType = (head: Uint8Array) => {
  const image = imageType(head);
  return image !== undefined
    ? IMAGE_NAMES[image]
    : (MAGIC.find(([bytes]) => bytes.every((byte, index) => head[index] === byte))?.[1] ??
        "binary data");
};

/** The length of the bytes that end on a whole UTF-8 character. */
const wholeCharacters = (bytes: Uint8Array) => {
  for (let index = bytes.length - 1; index >= Math.max(0, bytes.length - 4); index--) {
    const byte = bytes[index]!;
    if (byte < 0x80) return bytes.length;
    if (byte >= 0xc0) {
      const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      return index + width <= bytes.length ? bytes.length : index;
    }
  }
  return bytes.length;
};

const decoder = new TextDecoder("utf-8", { fatal: true });
const asText = (bytes: Uint8Array) => {
  if (bytes.includes(0)) return undefined;
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
};

const lenient = new TextDecoder("utf-8");

type Refuse = (path: string) => OrchestratorMcpFailure | undefined;

const readFilePart = Effect.fn("Nuko.botFileReadPart")(function* (
  handle: NodeFSP.FileHandle,
  path: string,
  size: number,
  offset: number,
  limit: number,
) {
  const read = (length: number, position: number) =>
    fs(path, async () => {
      const buffer = new Uint8Array(Math.max(0, length));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      return buffer.subarray(0, bytesRead);
    });
  const head = yield* read(Math.min(SNIFF_BYTES, size), 0);
  const refuseBinary = () =>
    failure(
      `${path} is not text (${binaryType(head)}, ${size} bytes), so it is not returned.`,
      "capability_denied",
    );
  const headIsText =
    asText(head.subarray(0, size > SNIFF_BYTES ? wholeCharacters(head) : head.length)) !==
    undefined;
  // Only content that is not text is an image, so a note that starts with "GIF89a" stays text.
  const image = headIsText ? undefined : imageType(head);
  if (image !== undefined) {
    if (size > IMAGE_READ_MAX_BYTES)
      return yield* failure(
        `${path} is a ${IMAGE_NAMES[image]} of ${size.toLocaleString("en-US")} bytes, over the ${IMAGE_READ_MAX_BYTES.toLocaleString("en-US")}-byte limit. Take a smaller capture (one window or region, or a lower scale) and read that.`,
        "capability_denied",
      );
    const bytes = yield* read(size, 0);
    return {
      kind: "image" as const,
      path,
      size,
      mimeType: image,
      data: Buffer.from(bytes).toString("base64"),
    };
  }
  if (!headIsText) return yield* refuseBinary();
  if (offset >= size) return { kind: "file" as const, path, size, offset, text: "" };
  // Three extra bytes, so an offset inside a character still leaves `limit` bytes after it.
  const read3 = yield* read(Math.min(limit + 3, size - offset), offset);
  let start = 0;
  while (start < Math.min(3, read3.length) && (read3[start]! & 0xc0) === 0x80) start++;
  let bytes = read3.subarray(start, start + limit);
  const partStart = offset + start;
  if (partStart + bytes.length < size) {
    bytes = bytes.subarray(0, wholeCharacters(bytes));
    const newline = bytes.lastIndexOf(0x0a);
    if (newline >= bytes.length / 2) bytes = bytes.subarray(0, newline + 1);
  }
  const partEnd = partStart + bytes.length;
  if (partEnd <= offset && partEnd < size)
    return yield* failure(`Give a limit of at least ${MIN_LIMIT_BYTES} bytes.`);
  const raw = asText(bytes);
  if (raw === undefined) return yield* refuseBinary();
  const beforeStart = Math.max(0, partStart - MASK_CONTEXT_BYTES);
  let before = yield* read(partStart - beforeStart, beforeStart);
  let skip = 0;
  while (skip < Math.min(3, before.length) && (before[skip]! & 0xc0) === 0x80) skip++;
  before = before.subarray(skip);
  const after = yield* read(Math.min(MASK_CONTEXT_BYTES, size - partEnd), partEnd);
  const beforeText = lenient.decode(before);
  const whole = beforeText + raw + lenient.decode(after.subarray(0, wholeCharacters(after)));
  const { text, masked } = maskSecretsIn(whole, beforeText.length, beforeText.length + raw.length);
  return {
    kind: "file" as const,
    path,
    size,
    offset,
    text,
    ...(partEnd < size ? { nextOffset: partEnd } : {}),
    ...(masked > 0 ? { maskedSecrets: masked } : {}),
  };
});

const readFolderPartFromFd = Effect.fn("Nuko.botFolderReadPartFromFd")(function* (
  fd: number,
  path: string,
  offset: number,
  refuse: Refuse,
) {
  const page = yield* readOpenedDirectoryPage(
    fd,
    FOLDER_SCAN_MAX_ENTRIES,
    offset,
    FOLDER_READ_MAX_ENTRIES,
  ).pipe(
    Effect.mapError((error) =>
      failure(
        error.message,
        error.unavailable === true ? "orchestration_error" : "invalid_request",
      ),
    ),
  );
  type ListedEntry = typeof Entry.Type;
  const entries: ReadonlyArray<ListedEntry> = page.entries.map((entry) => {
    const entryPath = NodePath.join(path, entry.name);
    const refused = refuse(entryPath) === undefined ? {} : { refused: true as const };
    return {
      name: entry.name,
      kind: entry.kind,
      ...(entry.size === undefined ? {} : { size: entry.size }),
      ...refused,
    };
  });
  const next = offset + entries.length;
  return {
    kind: "folder" as const,
    path,
    entryCount: page.entryCount,
    offset,
    entries,
    ...(next < page.entryCount ? { nextOffset: next } : {}),
    ...(page.truncated ? { truncated: true as const } : {}),
  };
});

const realOrSelf = (path: string) =>
  fs(path, () => NodeFSP.realpath(path)).pipe(Effect.orElseSucceed(() => path));

/** Reads on this machine, for a Bot here or for a linked server's Bot. */
const readHere = Effect.fn("Nuko.botFileReadHere")(function* (input: Parameters) {
  const home = yield* HostProcess.HomeDirectory;
  const config = yield* ServerConfig.ServerConfig;
  const written =
    input.path === "~"
      ? home
      : input.path.startsWith("~/")
        ? NodePath.join(home, input.path.slice(2))
        : input.path;
  if (!NodePath.isAbsolute(written))
    return yield* failure("Give an absolute path, or one that starts with ~.");
  const requested = NodePath.resolve(written);
  const homes = [home, yield* realOrSelf(home)];
  const secrets = yield* Effect.promise(() => resolveServerProtectedFolders(config));
  const refuse: Refuse = (path) => {
    for (const candidate of homes) {
      const reason = refusedPathReason(path, candidate, secrets);
      if (reason !== undefined)
        return failure(
          `${input.path} is not read: ${reason}. A Bot never reads credentials.`,
          "capability_denied",
        );
    }
    return undefined;
  };
  const asWritten = refuse(requested);
  if (asWritten !== undefined) return yield* asWritten;
  // A symlink may lead into a refused folder, so the real path is checked too.
  const real = yield* fs(input.path, () => NodeFSP.realpath(requested));
  const resolved = refuse(real);
  if (resolved !== undefined) return yield* resolved;
  const offset = input.offset ?? 0;
  // Open with O_NOFOLLOW + O_NONBLOCK, then verify the kernel-authoritative path of the opened
  // descriptor before reading a single byte so a concurrent symlink/rename swap cannot escape.
  const opened = yield* fs(input.path, () =>
    NodeFSP.open(
      real,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK | (NodeFS.constants.O_NOFOLLOW ?? 0),
    ),
  ).pipe(Effect.result);
  if (opened._tag === "Failure") {
    // Fail closed if the OS cannot open a verifiable descriptor (e.g. ELOOP after a symlink swap,
    // or directory listing on Windows where Node cannot open a directory fd for verification).
    const platform = yield* HostProcess.Platform;
    if (platform === "win32") {
      const stat = yield* fs(input.path, () => NodeFSP.lstat(real)).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (stat?.isDirectory() === true) {
        return yield* failure(
          `${input.path} is not read: descriptor-safe folder listing is unsupported on win32.`,
          "orchestration_error",
        );
      }
    }
    return yield* opened.failure;
  }
  const handle = opened.success;
  return yield* Effect.gen(function* () {
    const verified = yield* verifyOpenedFdPath(handle, real);
    if (!verified.ok) {
      if (verified.reason === "missing_python") {
        return yield* failure(
          "Reading files on macOS requires Python 3 for descriptor-safe path checks (install python3 via Homebrew or run `xcode-select --install`).",
          "orchestration_error",
        );
      }
      return yield* failure(
        `${input.path} is not read: the opened file path could not be verified.`,
        "capability_denied",
      );
    }
    const fdPath = verified.path;
    const openedRefusal = refuse(fdPath);
    if (openedRefusal !== undefined) return yield* openedRefusal;
    const stat = yield* fs(input.path, () => handle.stat());
    if (stat.isDirectory()) {
      return yield* readFolderPartFromFd(handle.fd, fdPath, offset, refuse);
    }
    if (!stat.isFile()) return yield* failure(`${input.path} is not a file or a folder.`);
    return yield* readFilePart(
      handle,
      fdPath,
      stat.size,
      offset,
      input.limit ?? FILE_READ_MAX_BYTES,
    );
  }).pipe(Effect.ensuring(Effect.promise(() => handle.close()).pipe(Effect.ignore)));
});

const callerBot = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = scope.thread;
  const bots = yield* BotService.BotService;
  if (thread === undefined || thread.subagent === true || !(yield* bots.isBot(thread.threadId)))
    return yield* failure("Only a Bot reads files with this tool.", "capability_denied");
});

const TOO_OLD = /'t3_bot_file_read' not found|Unknown tool:? '?t3_bot_file_read/u;

const readLinked = Effect.fn("Nuko.botFileReadLinked")(function* (
  environmentId: EnvironmentId,
  input: Parameters,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.linkedEnvironments === false) return yield* linkedEnvironmentsOff;
  const forwarding = yield* Effect.serviceOption(PeerForwarding);
  if (Option.isNone(forwarding))
    return yield* failure("This machine cannot reach linked machines.", "orchestration_error");
  return yield* forwarding.value.call(scope, NukoBotFileRead, environmentId, input).pipe(
    Effect.catchIf(
      (error) => TOO_OLD.test(error.message),
      Effect.fnUntraced(function* () {
        const links = yield* Effect.serviceOption(PeerLinks);
        const link = Option.isNone(links)
          ? Option.none()
          : yield* links.value.get(environmentId).pipe(Effect.orElseSucceed(Option.none));
        const machine = Option.isSome(link) ? link.value.label : environmentId;
        return yield* failure(
          `${machine}'s Nuko is too old to read files. Start a worker there with t3_thread_launch to read the file, or ask Julio to update Nuko on ${machine}.`,
          "capability_denied",
        );
      }),
    ),
  );
});

export const nukoBotFileRead = Effect.fn("Nuko.botFileRead")(function* (input: Parameters) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    const refusal = linkedBotCallRefusal(scope, LINKED_FILE_READ);
    if (refusal !== undefined) return yield* failure(refusal, "capability_denied");
    // A forwarded call reads here; readHere ignores environmentId, so it never reaches further.
    return yield* readHere(input);
  }
  yield* callerBot;
  const target =
    input.environmentId === undefined ? undefined : remoteTarget(scope, input.environmentId);
  return target === undefined ? yield* readHere(input) : yield* readLinked(target, input);
});

export const nukoBotFileReadHandler = McpToolAccess.reads(nukoBotFileRead);
