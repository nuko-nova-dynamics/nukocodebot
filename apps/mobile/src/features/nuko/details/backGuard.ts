import { createContext, use, useEffect, useRef } from "react";

type Guard = { current: (() => void) | null };

/**
 * Lets something open inside a page of a Bot's details (a routine being edited) take the page's
 * Back first, so leaving goes through its own "Discard changes?" check.
 */
export const NukoBackGuardContext = createContext<Guard | null>(null);

/** The page's holder for the guard of whatever is open inside it. */
export function useNukoBackGuardHolder(): Guard {
  return useRef<(() => void) | null>(null);
}

/** Registers `guard` as the page's Back while the calling component is open. */
export function useNukoBackGuard(guard: () => void) {
  const holderRef = use(NukoBackGuardContext);
  const latestRef = useRef(guard);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the page's Back pointed at this render's close, which reads the current draft
  useEffect(() => {
    latestRef.current = guard;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the page's Back is outside this component; it is taken while the editor is open and released when it closes
  useEffect(() => {
    if (holderRef === null) return;
    const take = () => latestRef.current();
    holderRef.current = take;
    return () => {
      if (holderRef.current === take) holderRef.current = null;
    };
  }, [holderRef]);
}
