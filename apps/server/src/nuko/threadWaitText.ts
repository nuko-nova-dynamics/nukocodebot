// Nuko wording for waiting on threads. Upstream told an agent to call `t3_thread_wait` again after
// every timeout without `next`, and a `t3_thread_launch` thread never gets `next`, so one worker
// re-read its whole context 15 times in 16 minutes waiting on a test thread (Dec 12 2026).

export const NUKO_THREAD_WAIT_DESCRIPTION =
  "Wait up to 45 s for a thread's run when this turn needs its result now. No `runId`: latest. Idle: at once. Each call re-reads your whole context, so never loop on it. On timeout with `next`, end your turn; its completion wakes you. Without `next`, wait at most once more, then end your turn and say whether its end wakes you (its first run, when you launched it with `notifyOnCompletion`; a Bot's own worker) or someone must check back. Never interrupt or relaunch a running thread just to be woken.";

const UPSTREAM_LAUNCH_FOLLOW_UP = "Follow it with `t3_thread_read` or `t3_thread_wait`.";
const NUKO_LAUNCH_FOLLOW_UP =
  "To act on its result, pass `notifyOnCompletion` and end your turn (a Bot skips it: its worker watch wakes it); use `t3_thread_wait` only for a short run whose result this turn needs.";

/** `t3_thread_launch`'s description with a wake on completion in place of a wait. */
export const nukoThreadLaunchDescription = (description: string): string =>
  description.replace(UPSTREAM_LAUNCH_FOLLOW_UP, NUKO_LAUNCH_FOLLOW_UP);
