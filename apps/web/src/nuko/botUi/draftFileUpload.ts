import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { runAttachmentUploadCycle } from "@t3tools/client-runtime/state/attachments";
import * as Effect from "effect/Effect";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { attachmentEnvironment } from "../../state/attachments";
import { readPreparedConnection } from "../../state/session";

const postFile = async (url: string, file: File, mimeType: string, signal: AbortSignal) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": mimeType },
    body: file,
    signal,
  });
  if (!response.ok) throw new Error(`The upload answered ${response.status}.`);
};

/**
 * Sends a file the owner added on an email draft card to his server, which holds it until the email
 * goes out through the mail service. Resolves to the upload's id, or null when it did not go.
 */
export function uploadDraftFile(environmentId: EnvironmentId, file: File): Promise<string | null> {
  const mimeType = (file.type || "application/octet-stream").toLowerCase();
  return Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: { type: "file", name: file.name, mimeType, sizeBytes: file.size },
      resolveUploadUrl: (relativeUrl) => {
        const connection = readPreparedConnection(environmentId);
        return connection ? resolveAssetUrl(connection.httpBaseUrl, relativeUrl) : null;
      },
      transport: (url) =>
        Effect.tryPromise({
          try: (signal) => postFile(url, file, mimeType, signal),
          catch: attachmentUploadError,
        }),
    }),
  ).then((result) => (result.status === "uploaded" ? result.attachmentId : null));
}
