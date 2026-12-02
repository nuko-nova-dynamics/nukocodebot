import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as OtherMachines from "./otherMachines.ts";
import { botToolsPeerRouteLayer } from "./peerHttp.ts";

/** A Bot's tools on its other machines: the route linked machines ask, and the asking side. */
export const withBotToolsElsewhere = <A, E, R>(routes: Layer.Layer<A, E, R>) =>
  Layer.merge(routes, botToolsPeerRouteLayer).pipe(
    Layer.provide(OtherMachines.layer.pipe(Layer.provide(ProjectionStore.layer))),
  );
