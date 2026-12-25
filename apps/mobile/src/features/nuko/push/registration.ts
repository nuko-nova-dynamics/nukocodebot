import { connectionRoutes, credentialConnectionId } from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcUnavailableError,
  currentSession,
  requestInSession,
  unregisterRemovedDirectPushSession,
  type RpcSession,
} from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  createRuntimeCommand,
  type AtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_PUSH_WS_METHODS,
  NukoPushError,
  type NukoPushRegistration,
} from "@t3tools/contracts/nuko/push";
import type { NukoPushStatus } from "@t3tools/contracts/nuko/pushStatus";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Application from "expo-application";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentSession } from "../../../state/session";
import {
  requestAgentNotificationPermission,
  type NotificationPermissionResult,
} from "../../agent-awareness/notificationPermissions";
import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { apnsEnvironment } from "./apnsEnvironment";
import { DirectPushStore, isPairedDirectRoute } from "./registrationStore";

export type DirectPushServer = {
  readonly label: string;
  readonly enabled: boolean;
  readonly state:
    | "checking"
    | "offline"
    | "unavailable"
    | "unsupported-build"
    | "off"
    | "unregister-pending"
    | "registering"
    | "registered"
    | "error";
  readonly status: NukoPushStatus | null;
};

interface DirectPushState {
  readonly permission: NotificationPermissionResult | null;
  readonly servers: ReadonlyMap<EnvironmentId, DirectPushServer>;
  readonly pendingRemovals: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}

export const directPushRegistrationAtom = Atom.make<DirectPushState>({
  permission: null,
  servers: new Map(),
  pendingRemovals: [],
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:nuko-direct-push"));

interface PushConnection {
  readonly label: string;
  readonly connected: boolean;
  readonly connectionId: string | null;
  readonly sessionId: string | null;
  readonly sessionKnown: boolean;
  readonly transport: RpcSession | null;
}

const connectionsAtom = Atom.make((get) => {
  const connections = new Map<EnvironmentId, PushConnection>();
  const catalog = get(environmentCatalog.catalogValueAtom);
  for (const [id, entry] of catalog.entries) {
    const directRoutes = connectionRoutes(entry).filter((route) =>
      isPairedDirectRoute({ ...route, profile: Option.getOrNull(route.profile) }),
    );
    if (directRoutes.length === 0) continue;
    const state = AsyncResult.getOrElse(get(environmentCatalog.stateAtom(id)), () => null);
    const prepared = Option.getOrNull(get(environmentSession.preparedConnectionValueAtom(id)));
    const target = prepared?.target;
    const credentialId =
      target?._tag === "BearerConnectionTarget" &&
      directRoutes.some(
        (route) =>
          route.target._tag === "BearerConnectionTarget" &&
          route.target.connectionId === target.connectionId,
      )
        ? credentialConnectionId(target.connectionId)
        : null;
    const session = get(environmentSession.sessionStateAtom(id));
    const transport = AsyncResult.getOrElse(
      get(environmentSession.transportSessionAtom(id)),
      Option.none<RpcSession>,
    );
    connections.set(id, {
      label: entry.target.label,
      connected: entry.enabled && state?.phase === "connected",
      connectionId: credentialId,
      sessionId:
        AsyncResult.isSuccess(session) && !session.waiting && session.value.authenticated
          ? (session.value.sessionId ?? null)
          : null,
      sessionKnown: !AsyncResult.isInitial(session) && !session.waiting,
      transport: Option.getOrNull(transport),
    });
  }
  return connections;
});

const readStore = createRuntimeCommand(connectionAtomRuntime, {
  label: "nuko:push:read-local-state",
  execute: (_input: void) => DirectPushStore.pipe(Effect.flatMap((store) => store.read)),
});

const updatePreference = createRuntimeCommand(connectionAtomRuntime, {
  label: "nuko:push:update-local-state",
  execute: (input: Parameters<DirectPushStore["Service"]["update"]>) =>
    DirectPushStore.pipe(Effect.flatMap((store) => store.update(...input))),
});

const running = new Map<EnvironmentId, Promise<void>>();

const flushRemoved = createRuntimeCommand(connectionAtomRuntime, {
  label: "nuko:push:unregister-removed",
  execute: Effect.fn("NukoPush.unregisterRemoved")(function* (_input: void) {
    const store = yield* DirectPushStore;
    const { pending } = yield* store.read;
    yield* Effect.forEach(
      pending,
      (entry) =>
        Effect.promise(() => running.get(entry.target.environmentId) ?? Promise.resolve()).pipe(
          Effect.andThen(unregisterRemovedDirectPushSession(entry)),
          Effect.flatMap((removed) => (removed ? store.complete(entry.sessionId) : Effect.void)),
        ),
      { concurrency: 3, discard: true },
    );
  }),
});

const flushSaved = createRuntimeCommand(connectionAtomRuntime, {
  label: "nuko:push:unregister-other-saved-routes",
  execute: Effect.fn("NukoPush.unregisterOtherSavedRoutes")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly currentSessionId: string;
  }) {
    const store = yield* DirectPushStore;
    const endpoints = yield* store.endpoints(input.environmentId);
    const otherSessions = endpoints.filter((entry) => entry.sessionId !== input.currentSessionId);
    if (otherSessions.length === 0) return true;
    const removedIds = yield* Effect.forEach(
      otherSessions,
      (entry) =>
        unregisterRemovedDirectPushSession(entry).pipe(
          Effect.map((removed) => (removed ? entry.sessionId : null)),
        ),
      { concurrency: "unbounded" },
    );
    yield* store.update(input.environmentId, (row) => ({
      ...row,
      registrations: row.registrations.filter(
        (registration) => !removedIds.includes(registration.sessionId),
      ),
    }));
    return removedIds.every((id) => id !== null);
  }),
});

const commands = {
  status: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "nuko:push:status",
    tag: NUKO_PUSH_WS_METHODS.status,
  }),
  register: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "nuko:push:register",
    tag: NUKO_PUSH_WS_METHODS.register,
    execute: Effect.fnUntraced(function* (
      input: NukoPushRegistration & { readonly transport: RpcSession },
      _registry,
      environmentId,
    ) {
      const { transport, ...registration } = input;
      if ((yield* currentSession()) !== transport) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId,
          message: "Connection changed.",
        });
      }
      return yield* requestInSession(transport, NUKO_PUSH_WS_METHODS.register, registration);
    }),
  }),
  unregister: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "nuko:push:unregister",
    tag: NUKO_PUSH_WS_METHODS.unregister,
  }),
};

const run = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  Effect.runPromise(command.run(appAtomRegistry, input).pipe(Effect.timeout("12 seconds")));

const isPushError = Schema.is(NukoPushError);
const isScopeError = Schema.is(EnvironmentAuthorizationError);
const unknownStatusRpc = `Unknown request tag: ${NUKO_PUSH_WS_METHODS.status}`;
const errorIsUnavailable = (error: unknown) =>
  isScopeError(error) ||
  (isPushError(error) && (error.reason === "unavailable" || error.reason === "session")) ||
  error === unknownStatusRpc ||
  (error instanceof Error && error.message.includes(unknownStatusRpc));

const updateState = (update: (state: DirectPushState) => DirectPushState) =>
  appAtomRegistry.update(directPushRegistrationAtom, update);

function projectServer(environmentId: EnvironmentId, patch: Partial<DirectPushServer>) {
  const connection = appAtomRegistry.get(connectionsAtom).get(environmentId);
  if (!connection) return;
  updateState((state) => {
    const prior = state.servers.get(environmentId);
    const servers = new Map(state.servers).set(environmentId, {
      enabled: prior?.enabled ?? false,
      state: prior?.state ?? "checking",
      status: prior?.status ?? null,
      ...patch,
      label: connection.label,
    });
    return { ...state, servers };
  });
}

let tokenRead: Promise<string | null> | null = null;
let latestToken: string | null = null;

function readNativeToken() {
  if (latestToken !== null) return Promise.resolve(latestToken);
  tokenRead ??= Effect.runPromise(
    Effect.tryPromise({
      try: () => Notifications.getDevicePushTokenAsync(),
      catch: () => null,
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.map((token) =>
        token.type === "ios" && typeof token.data === "string" ? token.data : null,
      ),
    ),
  )
    .then((token) => (latestToken ??= token))
    .finally(() => {
      tokenRead = null;
    });
  return tokenRead;
}

function refreshPermission() {
  return Notifications.getPermissionsAsync().then((permission) => {
    const next: NotificationPermissionResult = permission.granted
      ? { type: "granted" }
      : { type: "denied", canAskAgain: permission.canAskAgain };
    updateState((state) => ({ ...state, permission: next }));
    return next;
  });
}

function serial(environmentId: EnvironmentId, action: () => Promise<void>) {
  const previous = running.get(environmentId) ?? Promise.resolve();
  const next = previous.then(action).catch(() => {
    projectServer(environmentId, { state: "error" });
  });
  running.set(environmentId, next);
  void next.then(() => {
    if (running.get(environmentId) === next) running.delete(environmentId);
  });
  return next;
}

async function syncServer(environmentId: EnvironmentId) {
  const connection = appAtomRegistry.get(connectionsAtom).get(environmentId);
  if (!connection) return;
  const { preferences } = await run(readStore, undefined);
  const preference = preferences.find((row) => row.environmentId === environmentId);
  const enabled = preference?.enabled ?? false;
  const registrations = preference?.registrations ?? [];
  projectServer(environmentId, { enabled });
  if (!enabled && registrations.length === 0) {
    projectServer(environmentId, { state: "off", status: null });
    return;
  }
  if (!connection.connected) {
    projectServer(environmentId, {
      state: !enabled && registrations.length > 0 ? "unregister-pending" : "offline",
    });
    return;
  }
  if (connection.connectionId === null) {
    projectServer(environmentId, { state: "offline" });
    return;
  }
  const { sessionId, connectionId } = connection;
  if (sessionId === null || connection.transport === null) {
    projectServer(environmentId, { state: connection.sessionKnown ? "unavailable" : "checking" });
    return;
  }
  const currentRegistration = registrations.some(
    (registration) => registration.sessionId === sessionId,
  );
  const shouldRegister =
    enabled &&
    (appAtomRegistry.get(directPushRegistrationAtom).permission ?? (await refreshPermission()))
      .type === "granted";
  let status: NukoPushStatus | null = null;
  try {
    if (!shouldRegister) {
      if (currentRegistration) {
        projectServer(environmentId, { state: "unregister-pending" });
        if (!sameSession(environmentId, connection)) return;
        await run(commands.unregister, { environmentId, input: undefined });
        await run(updatePreference, [
          environmentId,
          (row) => ({
            ...row,
            registrations: row.registrations.filter(
              (registration) => registration.sessionId !== sessionId,
            ),
          }),
        ]);
      }
      const allUnregistered = await run(flushSaved, { environmentId, currentSessionId: sessionId });
      projectServer(environmentId, {
        state: allUnregistered ? "off" : "unregister-pending",
        status: null,
      });
      return;
    }
    status = await run(commands.status, { environmentId, input: undefined });
    const entitlement = await Application.getIosPushNotificationServiceEnvironmentAsync();
    const environment = apnsEnvironment(
      entitlement,
      entitlement === null &&
        (await Application.getIosApplicationReleaseTypeAsync()) ===
          Application.ApplicationReleaseType.APP_STORE,
    );
    const bundleId = Application.applicationId;
    if (bundleId === null || environment === null) {
      projectServer(environmentId, { state: "unsupported-build", status });
      return;
    }
    projectServer(environmentId, { state: "registering", status });
    const token = await readNativeToken();
    if (token === null || !token.length) {
      projectServer(environmentId, { state: "error" });
      return;
    }
    const saved = await run(updatePreference, [
      environmentId,
      (row) => ({
        ...row,
        registrations: currentRegistration
          ? row.registrations
          : [...row.registrations, { sessionId, connectionId }],
      }),
    ]);
    if (!saved || !sameSession(environmentId, connection)) return;
    const result = await run(commands.register, {
      environmentId,
      input: {
        token: Redacted.make(token),
        bundleId,
        environment,
        transport: connection.transport,
      },
    });
    projectServer(environmentId, {
      state: result.registered ? "registered" : "error",
      status: result,
    });
  } catch (error) {
    const state =
      !shouldRegister && registrations.length > 0
        ? "unregister-pending"
        : errorIsUnavailable(error)
          ? "unavailable"
          : "error";
    projectServer(environmentId, { state, status });
  }
}

function sameSession(environmentId: EnvironmentId, previous: PushConnection) {
  const current = appAtomRegistry.get(connectionsAtom).get(environmentId);
  return (
    current !== undefined &&
    current.sessionId === previous.sessionId &&
    current.connectionId === previous.connectionId &&
    current.transport === previous.transport
  );
}

function directPushEnabled() {
  return Platform.OS === "ios" && !hasCloudPublicConfig();
}

export function setDirectPushEnabled(
  environmentId: EnvironmentId,
  enabled: boolean,
): Promise<void> {
  if (!directPushEnabled()) return Promise.resolve();
  return serial(environmentId, async () => {
    const saved = await run(updatePreference, [environmentId, (row) => ({ ...row, enabled })]);
    if (!saved) return;
    projectServer(environmentId, { enabled });
    if (enabled) {
      const permission = await Effect.runPromise(requestAgentNotificationPermission);
      updateState((state) => ({ ...state, permission }));
    }
    await syncServer(environmentId);
  });
}

export function retryDirectPushRegistration(environmentId: EnvironmentId) {
  if (!directPushEnabled()) return Promise.resolve();
  return serial(environmentId, async () => {
    await refreshPermission();
    await syncServer(environmentId);
  });
}

async function refreshPending() {
  const { pending } = await run(readStore, undefined);
  const removals = new Map(
    pending.map((entry) => [
      entry.target.environmentId,
      {
        environmentId: entry.target.environmentId,
        label: entry.target.label,
      },
    ]),
  );
  updateState((state) => ({ ...state, pendingRemovals: [...removals.values()] }));
}

let flushing: Promise<void> | null = null;
let pendingRetryRequested = false;
function retryPending() {
  if (flushing !== null) {
    pendingRetryRequested = true;
    return;
  }
  flushing = refreshPending()
    .then(async () => {
      if (
        AppState.currentState !== "active" ||
        appAtomRegistry.get(environmentCatalog.networkStatusValueAtom) === "offline"
      )
        return;
      await Effect.runPromise(flushRemoved.run(appAtomRegistry, undefined));
      await refreshPending();
    })
    .catch(() => undefined)
    .finally(() => {
      flushing = null;
      if (pendingRetryRequested) {
        pendingRetryRequested = false;
        retryPending();
      }
    });
}

export function startDirectPushRegistration(): () => void {
  if (!directPushEnabled()) return () => undefined;
  const schedule = (id: EnvironmentId) => void serial(id, () => syncServer(id));
  const syncAll = () => {
    if (AppState.currentState !== "active") return;
    for (const id of appAtomRegistry.get(connectionsAtom).keys()) schedule(id);
    retryPending();
  };
  let previous: ReadonlyMap<EnvironmentId, PushConnection> = new Map();
  const unsubscribe = appAtomRegistry.subscribe(
    connectionsAtom,
    (connections) => {
      updateState((state) => ({
        ...state,
        servers: new Map([...state.servers].filter(([id]) => connections.has(id))),
      }));
      for (const [id, connection] of connections) {
        const before = previous.get(id);
        if (
          AppState.currentState === "active" &&
          (before?.connected !== connection.connected ||
            before?.sessionKnown !== connection.sessionKnown ||
            before?.sessionId !== connection.sessionId ||
            before?.transport !== connection.transport ||
            before?.connectionId !== connection.connectionId ||
            before?.label !== connection.label)
        )
          schedule(id);
      }
      previous = connections;
    },
    { immediate: true },
  );
  const network = appAtomRegistry.subscribe(environmentCatalog.networkStatusValueAtom, (status) => {
    if (status === "online" && AppState.currentState === "active") retryPending();
  });
  const catalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, retryPending);
  const foreground = () => {
    latestToken = null;
    void refreshPermission()
      .catch(() => undefined)
      .then(syncAll);
  };
  const appState = AppState.addEventListener("change", (state) => {
    if (state === "active") foreground();
  });
  const token = Notifications.addPushTokenListener((event) => {
    if (event.type === "ios" && typeof event.data === "string" && event.data !== latestToken) {
      latestToken = event.data;
      syncAll();
    }
  });
  if (AppState.currentState === "active") foreground();
  return () => {
    unsubscribe();
    network();
    catalog();
    appState.remove();
    token.remove();
  };
}
