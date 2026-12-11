import type { BotWorkerRequest } from "@t3tools/client-runtime/state/thread-requests";
import { describe, expect, it } from "vite-plus/test";

import { NUKO_WORKER_RECEIPTS_MAX, nukoSettledWorkerRequests } from "./botWorkerRequests.logic";

const request = (id: string): BotWorkerRequest =>
  ({
    thread: { environmentId: "env", threadId: `worker-${id}` },
    title: `Worker ${id}`,
    approval: { requestId: `req-${id}` },
  }) as never;

describe("nukoSettledWorkerRequests", () => {
  it("keeps a line for each request that stopped waiting, drops it if it waits again, and keeps the newest few", () => {
    const [a, b, c] = [request("a"), request("b"), request("c")];
    const afterA = nukoSettledWorkerRequests([a, b], [b], []);
    expect(afterA).toEqual([a]);
    expect(nukoSettledWorkerRequests([b], [], afterA)).toEqual([a, b]);
    expect(nukoSettledWorkerRequests([], [a], [a, b])).toEqual([b]);
    expect(nukoSettledWorkerRequests([c], [c], [a])).toEqual([a]);

    const many = Array.from({ length: NUKO_WORKER_RECEIPTS_MAX + 2 }, (_, index) =>
      request(String(index)),
    );
    expect(nukoSettledWorkerRequests(many, [], [])).toEqual(many.slice(-NUKO_WORKER_RECEIPTS_MAX));
  });
});
