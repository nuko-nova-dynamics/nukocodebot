import * as Layer from "effect/Layer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { standbyCopyRouteLayer } from "./http.ts";
import * as StandbyService from "./StandbyService.ts";

export const withStandbyCopy = <A, E, R>(routes: Layer.Layer<A, E, R>) =>
  Layer.merge(routes, standbyCopyRouteLayer).pipe(
    Layer.provide(StandbyService.layer.pipe(Layer.provide(ProjectionStore.layer))),
  );
