import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

export const approvalPathIsUnaliased = Effect.fn("Nuko.approvalPathIsUnaliased")(function* (
  fs: FileSystem.FileSystem,
  path: string,
): Effect.fn.Return<boolean> {
  const real = yield* fs.realPath(path).pipe(Effect.result);
  if (real._tag === "Success") return real.success === path;
  if (real.failure.reason._tag !== "NotFound" || path === "/") return false;
  const link = yield* fs.readLink(path).pipe(Effect.result);
  if (link._tag === "Success" || link.failure.reason._tag !== "NotFound") return false;
  // A new file may not exist yet. Its nearest existing parent still has to match.
  return yield* approvalPathIsUnaliased(fs, path.slice(0, path.lastIndexOf("/")) || "/");
});
