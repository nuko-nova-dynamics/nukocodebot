import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext, use, type ComponentType, type ReactNode } from "react";
import { View } from "react-native";

import { useBarOverlap } from "../../../components/ui/useBarInset";
import { NukoStandbyChat, NukoStandbyOffer, NukoStandbyRecovery } from "./NukoStandbyChat";
import { useStandbyRoute } from "./chatState";

const StandbyRouteContext = createContext<
  | (ReturnType<typeof useStandbyRoute> & {
      readonly threadRef: ScopedThreadRef | null;
    })
  | null
>(null);

function routeParam(value: string | string[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined || first.trim() === "" ? null : first;
}

export function NukoThreadStandbyScope(props: {
  readonly params?:
    | {
        readonly environmentId?: string | string[];
        readonly threadId?: string | string[];
      }
    | undefined;
  readonly children: ReactNode;
}) {
  const environmentId = routeParam(props.params?.environmentId);
  const threadId = routeParam(props.params?.threadId);
  const threadRef =
    environmentId === null || threadId === null
      ? null
      : scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const standby = useStandbyRoute(threadRef);
  return (
    <StandbyRouteContext value={{ ...standby, threadRef }}>{props.children}</StandbyRouteContext>
  );
}

export function useNukoThreadStandbyFallback(Layout: ComponentType<{ children: ReactNode }>) {
  const standby = use(StandbyRouteContext);
  if (standby === null) return { keepRoute: false, view: null };
  const { ref, copy, route, hasHeldText } = standby;
  return {
    keepRoute: route !== "home" || hasHeldText,
    view:
      route === "standby" && ref !== null && copy !== null ? (
        <Layout>
          <NukoStandbyChat botRef={ref} copy={copy} />
        </Layout>
      ) : null,
  };
}

function StandbyFallbackFooter(props: {
  readonly threadRef: ScopedThreadRef;
  readonly offer: boolean;
  readonly recovery: boolean;
}) {
  const barOverlap = useBarOverlap();
  return (
    <View style={{ paddingTop: barOverlap }}>
      {props.offer ? <NukoStandbyOffer threadRef={props.threadRef} /> : null}
      {props.recovery ? <NukoStandbyRecovery threadRef={props.threadRef} /> : null}
    </View>
  );
}

export function useNukoThreadStandbyFooter() {
  const standby = use(StandbyRouteContext);
  if (standby === null) return null;
  const { threadRef, route, hasHeldText } = standby;
  if (threadRef === null || route === "standby" || (route === "home" && !hasHeldText)) return null;
  return (
    <StandbyFallbackFooter threadRef={threadRef} offer={route === "offer"} recovery={hasHeldText} />
  );
}
