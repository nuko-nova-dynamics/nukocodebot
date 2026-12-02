import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { ThreadId } from "../baseSchemas.ts";
import { NukoBotWorkerToolsInput, nukoWorkerToolsBatches } from "./botTools.ts";

const decodeInput = Schema.decodeUnknownSync(NukoBotWorkerToolsInput);

it("splits every row on screen into asks the server accepts", () => {
  const rows = Array.from({ length: 1001 }, (_, index) => ThreadId.make(`thread:${index}`));
  const batches = nukoWorkerToolsBatches(rows);
  expect(batches.map((batch) => batch.length)).toEqual([500, 500, 1]);
  expect(batches.flat()).toEqual(rows);
  for (const workerThreadIds of batches) decodeInput({ threadId: "thread:bot", workerThreadIds });
});
