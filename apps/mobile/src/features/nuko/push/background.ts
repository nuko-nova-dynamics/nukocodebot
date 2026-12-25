import { EnvironmentRegistry, connectionRoutes } from "@t3tools/client-runtime/connection";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { requireOptionalNativeModule } from "expo";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentShell } from "../../../state/shell";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { directPushBackgroundEnvironmentId } from "./backgroundPayload";
import { isPairedDirectRoute } from "./registrationStore";

const TASK_NAME = "nuko-direct-push-refresh";

const refreshPairedServer = createRuntimeCommand(connectionAtomRuntime, {
  label: "nuko:push:background-refresh",
  execute: Effect.fn("NukoPush.refreshPairedServer")(
    function* (environmentId: EnvironmentId, atoms) {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
      if (
        entry?.enabled !== true ||
        entry.unsupportedReason !== undefined ||
        !connectionRoutes(entry).some((route) =>
          isPairedDirectRoute({ ...route, profile: Option.getOrNull(route.profile) }),
        ) ||
        (yield* SubscriptionRef.get(registry.networkStatus)) === "offline"
      )
        return false;
      const atom = environmentShell.stateAtom(environmentId);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          yield* AtomRegistry.mount(atoms, atom);
          const previous = AsyncResult.getOrElse(atoms.get(atom), () => null);
          atoms.refresh(atom);
          yield* registry.retryNow(environmentId);
          return yield* AtomRegistry.toStreamResult(atoms, atom).pipe(
            Stream.filter((value) => value.status === "live" && value !== previous),
            Stream.runHead,
            Effect.map(Option.isSome),
          );
        }),
      );
    },
    Effect.timeoutOption("12 seconds"),
    Effect.map(Option.getOrElse(() => false)),
  ),
});

if (
  Platform.OS === "ios" &&
  !hasCloudPublicConfig() &&
  requireOptionalNativeModule("ExpoTaskManager")
) {
  const TaskManager = require("expo-task-manager") as typeof import("expo-task-manager");
  const controls = requireOptionalNativeModule<{
    readonly isProtectedDataAvailable?: () => Promise<boolean>;
  }>("T3NativeControls");
  TaskManager.defineTask<Notifications.NotificationTaskPayload>(
    TASK_NAME,
    async ({ data, error }) => {
      if (error || AppState.currentState === "active")
        return Notifications.BackgroundNotificationTaskResult.NoData;
      const environmentId = directPushBackgroundEnvironmentId(data);
      if (environmentId === null) return Notifications.BackgroundNotificationTaskResult.NoData;
      try {
        if ((await controls?.isProtectedDataAvailable?.()) !== true)
          return Notifications.BackgroundNotificationTaskResult.NoData;
        const result = await runAtomCommand(appAtomRegistry, refreshPairedServer, environmentId, {
          reportFailure: false,
        });
        if (AsyncResult.isSuccess(result) && result.value)
          return Notifications.BackgroundNotificationTaskResult.NewData;
      } catch {
        // The normal connection catches up on open when the network or keychain is unavailable.
      }
      return Notifications.BackgroundNotificationTaskResult.NoData;
    },
  );
  void TaskManager.isTaskRegisteredAsync(TASK_NAME)
    .then((registered) => (registered ? undefined : Notifications.registerTaskAsync(TASK_NAME)))
    .catch(() => undefined);
}
