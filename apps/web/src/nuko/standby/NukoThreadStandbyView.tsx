import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { ThreadRouteRenderState } from "~/threadRoutes";
import { NukoStandbyChat, NukoStandbyOffer, NukoStandbyRecovery } from "./NukoStandbyChat";
import { useStandbyRoute } from "./useStandbyRoute";

export function useNukoThreadStandbyView(
  threadRef: ScopedThreadRef | null,
  renderState: ThreadRouteRenderState,
) {
  const { copy, ref, route, hasHeldText } = useStandbyRoute(threadRef);
  const standbyView =
    route === "standby" && copy !== null && ref !== null ? (
      <NukoStandbyChat botRef={ref} copy={copy} />
    ) : null;
  const standbyFooter =
    threadRef !== null && standbyView === null ? (
      <>
        {route === "offer" ? <NukoStandbyOffer threadRef={threadRef} /> : null}
        {hasHeldText ? <NukoStandbyRecovery threadRef={threadRef} /> : null}
      </>
    ) : null;
  return {
    renderState:
      renderState === "missing" && (route !== "home" || hasHeldText)
        ? ("unreachable" as const)
        : renderState,
    standbyView,
    standbyFooter,
  };
}
