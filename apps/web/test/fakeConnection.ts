/**
 * nuko: import first in a test that renders the app on the fake environment. It seeds the app
 * runtime's layer memo map with the fake driver under the real driver layer, so the connection
 * layers find it built. Not in fakeEnvironment.ts: older tests import that inside a driver mock.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import * as Scope from "effect/Scope";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { setSlowRpcAckThresholdMsForTests } from "~/rpc/requestLatencyState";

import * as ConnectionDriver from "../../../packages/client-runtime/src/connection/driver.ts";
import { fakeDriver } from "./fakeEnvironment";

// The memo map every Atom.runtime in this registry builds its layers with. Mounted for good, so
// it outlives each test's app and keeps the seeded driver.
appAtomRegistry.mount(Atom.runtime.memoMap);
const memoMap = appAtomRegistry.get(Atom.runtime.memoMap);

// Built once in a scope that never closes, so the entry stays through every runtime rebuild. The
// fake's preflight answers `true`, which no caller reads as "ready": no route upgrade runs.
const seed = memoMap.getOrElseMemoize(ConnectionDriver.layer, Scope.makeUnsafe(), () =>
  Effect.succeed(
    Context.make(
      ConnectionDriver.ConnectionDriver,
      fakeDriver as unknown as ConnectionDriver.ConnectionDriver["Service"],
    ),
  ),
);
// oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- the seeded build above replaces the real layer's, so its needs are never asked for
Effect.runSync(seed as Effect.Effect<unknown>);
setSlowRpcAckThresholdMsForTests(2 ** 31 - 1);
