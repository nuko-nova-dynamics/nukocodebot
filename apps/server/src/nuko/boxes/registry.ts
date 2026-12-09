/**
 * The linked environments that are Nuko-managed instabox boxes, with their public URLs. Peer code
 * asks this synchronously before a call or a probe, so it lives in memory; the box controller loads
 * it from the ledger at start and keeps it current.
 */
const boxes = new Map<string, string>();

export const managedBoxes = {
  set: (environmentId: string, url: string) => void boxes.set(environmentId, url),
  delete: (environmentId: string) => void boxes.delete(environmentId),
  clear: () => boxes.clear(),
};

/** Whether `environmentId` is a box this server made and still owns. */
export const isManagedBox = (environmentId: string) => boxes.has(environmentId);

/** The box's public URL, for waking it before a call. */
export const managedBoxUrl = (environmentId: string) => boxes.get(environmentId);

/**
 * instabox's port proxy answers 502 to a request that gets no response for about 21 seconds, so a
 * wait on a box thread returns well before that.
 */
export const BOX_WAIT_CAP_MS = 15_000;

/** A forwarded `t3_thread_wait`'s longest piece: shorter for a box. */
export const nukoBoxWaitCapMs = (environmentId: string, cap: number) =>
  isManagedBox(environmentId) ? Math.min(cap, BOX_WAIT_CAP_MS) : cap;
