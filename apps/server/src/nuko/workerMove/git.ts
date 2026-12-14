// oxlint-disable effecttsgo/node-builtin-import -- Run bounded Git operations in local project checkouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

const MAX_BYTES = 2 * 1024 * 1024;
const SIZE_ERROR = "The worker's unfinished files exceed the 2 MiB move limit.";
const EncodedFile = Schema.String.check(Schema.isMaxLength(4 * 1024 * 1024));
export const Changes = Schema.Struct({
  staged: EncodedFile,
  unstaged: EncodedFile,
  untracked: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      content: EncodedFile,
      mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
    }),
  ).check(Schema.isMaxLength(1000)),
});
export type Changes = typeof Changes.Type;

export function git(cwd: string, args: ReadonlyArray<string>, input?: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = NodeChildProcess.execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        encoding: "buffer",
        maxBuffer: MAX_BYTES,
        timeout: 20_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      },
      (error, stdout) => {
        if (error === null) resolve(stdout);
        else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new Error(SIZE_ERROR));
        else
          reject(
            Object.assign(new Error(`Git could not ${args[0]} in the worker's repository.`), {
              code: error.code,
              stdout,
            }),
          );
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

const list = (output: Buffer) => {
  const text = output.toString("utf8");
  if (!Buffer.from(text).equals(output)) throw new Error("A worker file name is not valid UTF-8.");
  return text.split("\0").filter(Boolean);
};

export function safeFile(root: string, file: string) {
  if (
    file.includes("\\") ||
    file.includes(":") ||
    file
      .split("/")
      .some(
        (part) =>
          part === "" ||
          part === "." ||
          part === ".." ||
          /^\.git(?:$|[ .])/iu.test(part) ||
          /[. ]$/u.test(part),
      )
  )
    throw new Error("The worker has a file name this move cannot safely copy.");
  return NodePath.join(root, file);
}

const diffOptions = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
const ignored = async (cwd: string, paths: ReadonlyArray<string>) => {
  if (paths.length === 0) return false;
  try {
    return (
      (
        await git(
          cwd,
          ["check-ignore", "--no-index", "--stdin", "-z"],
          Buffer.from(paths.join("\0") + "\0"),
        )
      ).length > 0
    );
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
};

export async function captureChanges(cwd: string): Promise<Changes> {
  if ((await git(cwd, ["ls-files", "--unmerged", "-z"])).length > 0)
    throw new Error("Resolve the conflicted files before moving this worker.");
  const patch = ["--binary", "--full-index", "--no-renames", ...diffOptions];
  const staged = await git(cwd, ["diff", "--cached", ...patch, "HEAD"]);
  const unstaged = await git(cwd, ["diff", ...patch]);
  if (
    [staged, unstaged].some((part) =>
      /^(?:index .+ 160000|[+-]Subproject commit |(?:new|deleted) file mode 160000)/mu.test(
        part.toString("utf8"),
      ),
    )
  )
    throw new Error("This worker has submodule changes. Move them separately first.");
  const untracked: Array<Changes["untracked"][number]> = [];
  const pathsToCopy = list(await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]));
  let bytes = staged.length + unstaged.length + Buffer.byteLength(JSON.stringify(pathsToCopy));
  if (pathsToCopy.length > 1000) throw new Error("The worker has more than 1,000 untracked files.");
  if (bytes > MAX_BYTES) throw new Error(SIZE_ERROR);
  for (const file of pathsToCopy) {
    const absolute = safeFile(cwd, file);
    const stat = await NodeFSP.lstat(absolute);
    if (!stat.isFile())
      throw new Error(
        "The worker has an untracked symlink or special file. Set it aside before moving.",
      );
    if (bytes + stat.size > MAX_BYTES) throw new Error(SIZE_ERROR);
    const real = await NodeFSP.realpath(absolute);
    if (real !== absolute) throw new Error("An untracked file passes through a symlink.");
    const content = await NodeFSP.readFile(real);
    bytes += content.length;
    if (bytes > MAX_BYTES) throw new Error(SIZE_ERROR);
    untracked.push({
      path: file,
      content: content.toString("base64"),
      mode: stat.mode & 0o777,
    });
  }
  return { staged: staged.toString("base64"), unstaged: unstaged.toString("base64"), untracked };
}

export async function installChanges(cwd: string, changes: Changes) {
  const staged = Buffer.from(changes.staged, "base64");
  const unstaged = Buffer.from(changes.unstaged, "base64");
  const files = changes.untracked.map(({ path, content, mode }) => ({
    path,
    absolute: safeFile(cwd, path),
    content: Buffer.from(content, "base64"),
    mode,
  }));
  if (
    staged.length +
      unstaged.length +
      files.reduce((sum, file) => sum + file.content.length + Buffer.byteLength(file.path), 0) >
    MAX_BYTES
  )
    throw new Error(SIZE_ERROR);
  if (staged.length > 0)
    await git(cwd, ["apply", "--binary", "--index", "--whitespace=nowarn", "-"], staged);
  if (unstaged.length > 0)
    await git(cwd, ["apply", "--binary", "--whitespace=nowarn", "-"], unstaged);
  for (const { path, absolute, content, mode } of files) {
    const parts = path.split("/").slice(0, -1);
    let parent = cwd;
    for (const part of parts) {
      parent = NodePath.join(parent, part);
      await NodeFSP.mkdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await NodeFSP.lstat(parent)).isDirectory())
        throw new Error("An untracked path crosses a file or symlink on the destination.");
    }
    if (await ignored(cwd, [path]))
      throw new Error("The destination ignores an untracked file in this move.");
    await NodeFSP.writeFile(absolute, content, { flag: "wx", mode });
    await NodeFSP.chmod(absolute, mode);
  }
}
