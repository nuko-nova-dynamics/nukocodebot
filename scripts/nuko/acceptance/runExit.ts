/**
 * One shutdown path for a run that an interrupt can end at any moment. An interrupt is recorded
 * before anything is awaited, cleanup runs once, and the exit status is chosen only when the run
 * exits, so an interrupt that lands while shutdown is already under way still exits 130.
 */
export function runExit(options: {
  /** Stops whatever the run started; awaited once. A failure here does not skip cleanup. */
  readonly stop: () => Promise<unknown>;
  /** Removes what the run left behind; must not throw. */
  readonly cleanUp: () => void;
  readonly exit: (code: number) => void;
}) {
  let interrupted = false;
  let passed = false;
  let finishing: Promise<void> | undefined;
  const finish = () =>
    (finishing ??= (async () => {
      try {
        await options.stop();
      } catch {
        // Cleanup and the exit status still follow.
      }
      options.cleanUp();
      // A signal that arrived during synchronous cleanup is only dispatched when the event loop
      // next polls; let it complete a turn so the handler runs before the status is chosen.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      options.exit(interrupted ? 130 : passed ? 0 : 1);
    })());
  return {
    /** The run ended on its own; `result` decides the status unless an interrupt arrived. */
    finish: (result: boolean) => {
      passed = result;
      return finish();
    },
    /** SIGINT, SIGTERM or SIGHUP: the run exits 130 whatever state shutdown is in. */
    interrupt: () => {
      interrupted = true;
      return finish();
    },
  };
}
