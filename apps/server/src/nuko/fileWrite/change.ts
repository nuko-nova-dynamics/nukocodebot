// oxlint-disable effecttsgo/node-builtin-import -- Atomic publication and no-follow file opens need native flags.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

const MAX_BYTES = 200_000;
export type Change =
  | { action: "replace"; oldText: string; newText: string; replaceAll?: boolean | undefined }
  | { action: "create"; text: string; overwrite?: boolean | undefined };

class WriteRefusal extends Schema.TaggedError<WriteRefusal, { readonly brand: unique symbol }>()(
  "WriteRefusal",
  { message: Schema.String },
) {}

export const isWriteRefusal = Schema.is(WriteRefusal);

export const writeRefusal = (message: string) => new WriteRefusal({ message });

export const errno = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;
const missing = (cause: unknown) => errno(cause) === "ENOENT";

async function resolveAncestor(path: string): Promise<string> {
  try {
    return await NodeFSP.realpath(path);
  } catch (cause) {
    const parent = NodePath.dirname(path);
    if (!missing(cause) || parent === path) throw cause;
    if (
      await NodeFSP.lstat(path).catch((error: unknown) => {
        if (!missing(error)) throw error;
      })
    )
      throw writeRefusal("The path contains a dangling symlink.");
    return NodePath.join(await resolveAncestor(parent), NodePath.basename(path));
  }
}

async function previousFile(path: string) {
  const entry = await NodeFSP.lstat(path).catch((cause: unknown) => {
    if (!missing(cause)) throw cause;
  });
  if (entry === undefined) return undefined;
  if (!entry.isFile())
    throw writeRefusal("The target must be a regular file, without a final symlink.");
  const handle = await NodeFSP.open(
    path,
    NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== entry.ino || stat.dev !== entry.dev)
      throw writeRefusal("The target changed while opening it.");
    if (stat.size > MAX_BYTES) throw writeRefusal("The existing file exceeds 200,000 bytes.");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_BYTES) throw writeRefusal("The existing file exceeds 200,000 bytes.");
    const bytes = buffer.subarray(0, size);
    try {
      if (bytes.includes(0)) throw new Error();
      return {
        stat,
        bytes,
        text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      };
    } catch {
      throw writeRefusal("The existing file must be UTF-8 text.");
    }
  } finally {
    await handle.close();
  }
}

const newline = /\r\n|\r|\n/gu;
const ending = /(?:\r\n|\r|\n)+$/u;

function replacement(before: string, change: Extract<Change, { action: "replace" }>) {
  const style = before.match(/\r\n|\r|\n/u)?.[0] ?? "\n";
  const oldText = change.oldText.replace(newline, style);
  const newText = change.newText.replace(newline, style);
  if (oldText === "") throw writeRefusal("oldText must be nonempty.");
  const first = before.indexOf(oldText);
  if (!change.replaceAll && first !== -1 && before.indexOf(oldText, first + 1) !== -1)
    throw writeRefusal("oldText occurs more than once. Give a unique match or use replaceAll.");
  const parts = before.split(oldText);
  const count = parts.length - 1;
  if (count === 0) throw writeRefusal("oldText occurs 0 times.");
  if (
    parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0) +
      count * Buffer.byteLength(newText) >
    MAX_BYTES
  )
    throw writeRefusal("The resulting file exceeds 200,000 bytes.");
  return {
    count,
    text: parts.join(newText).replace(ending, "") + (before.match(ending)?.[0] ?? ""),
  };
}

export async function prepareChange(
  requested: string,
  change: Change,
  refuse: (path: string) => void,
) {
  const input = change.action === "create" ? [change.text] : [change.oldText, change.newText];
  if (input.some((text) => !text.isWellFormed() || text.includes("\0")))
    throw writeRefusal("Give valid UTF-8 text without NUL bytes.");
  if (input.reduce((sum, text) => sum + Buffer.byteLength(text), 0) > MAX_BYTES)
    throw writeRefusal("The supplied text exceeds 200,000 bytes.");
  refuse(requested);
  const parent = await resolveAncestor(NodePath.dirname(requested));
  const path = NodePath.join(parent, NodePath.basename(requested));
  refuse(path);
  const before = await previousFile(path);
  if (change.action === "replace" && before === undefined)
    throw writeRefusal("The file does not exist.");
  if (change.action === "create" && before !== undefined && !change.overwrite)
    throw writeRefusal("The file already exists. Set overwrite to replace it.");
  const { text, count } =
    change.action === "replace"
      ? replacement(before!.text, change)
      : { text: change.text, count: 0 };
  const bytesAfter = Buffer.byteLength(text);
  if (bytesAfter > MAX_BYTES) throw writeRefusal("The resulting file exceeds 200,000 bytes.");
  const result = {
    path,
    action: change.action,
    bytesBefore: before?.bytes.length ?? 0,
    bytesAfter,
    replacements: count,
  };
  const previousHash =
    before === undefined
      ? null
      : NodeCrypto.createHash("sha256").update(before.bytes).digest("hex");

  return {
    result,
    previousHash,
    publish: async () => {
      await NodeFSP.mkdir(parent, { recursive: true });
      if ((await NodeFSP.realpath(parent)) !== parent)
        throw writeRefusal("The parent folder changed before writing.");
      const temp = NodePath.join(parent, `.nuko-write-${NodeCrypto.randomUUID()}`);
      const mode = before === undefined ? undefined : before.stat.mode & 0o777;
      const file = await NodeFSP.open(temp, "wx", before === undefined ? 0o666 : 0o600);
      try {
        try {
          await file.writeFile(text, "utf8");
          if (mode !== undefined) await file.chmod(mode);
          await file.sync();
        } finally {
          await file.close();
        }
        if ((await NodeFSP.realpath(parent)) !== parent)
          throw writeRefusal("The parent folder changed before writing.");
        if (before === undefined) {
          // Link publishes a new name atomically and fails if a file appeared meanwhile.
          await NodeFSP.link(temp, path);
        } else {
          const current = await NodeFSP.lstat(path);
          const { stat } = before;
          if (
            current.ino !== stat.ino ||
            current.dev !== stat.dev ||
            current.ctimeMs !== stat.ctimeMs
          )
            throw writeRefusal("The target changed before writing.");
          await NodeFSP.rename(temp, path);
        }
      } finally {
        await NodeFSP.unlink(temp).catch(() => undefined);
      }
    },
  };
}

export const realOrSelf = (path: string) =>
  resolveAncestor(path).catch((cause: unknown) => {
    if (!isWriteRefusal(cause) && !missing(cause)) throw cause;
    return path;
  });
