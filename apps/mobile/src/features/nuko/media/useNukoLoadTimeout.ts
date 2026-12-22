import { useEffect, useRef, useState } from "react";

const NUKO_LOAD_TIMEOUT_MS = 20_000;

export function useNukoLoadTimeout(load: string | null, done: boolean): boolean {
  const [expired, setExpired] = useState(false);
  const arrived = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer is the only sign that a download hangs
  useEffect(() => {
    if (done) arrived.current = load;
    if (load === null || arrived.current === load) return;
    const timer = setTimeout(() => setExpired(true), NUKO_LOAD_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
      setExpired(false);
    };
  }, [load, done]);
  return expired && !done;
}
