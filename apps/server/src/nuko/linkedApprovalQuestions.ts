import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";

export const linkedApprovalLock = Semaphore.makeUnsafe(1);

export const linkedApprovalQuestion = Effect.fn("Nuko.linkedApprovalQuestion")(function* (
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const directory = path.join(config.baseDir, "bots", "linked-approval-questions");
  const digest = yield* Digest.Digest;
  const key = Hex.encode(
    yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`${threadId.length}:${threadId}${requestId}`))
      .pipe(Effect.orDie),
  );
  const filename = path.join(directory, key);
  return {
    read: fs.readFileString(filename).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
      }),
    ),
    write: (question: string) =>
      fs
        .makeDirectory(directory, { recursive: true })
        .pipe(
          Effect.andThen(fs.writeFileString(`${filename}.tmp`, question, { mode: 0o600 })),
          Effect.andThen(fs.rename(`${filename}.tmp`, filename)),
        ),
    clear: fs.remove(filename, { force: true }),
  };
});
