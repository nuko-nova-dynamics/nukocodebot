import { BearerConnectionTarget, credentialConnectionId } from "@t3tools/client-runtime/connection";
import {
  type ConnectionCatalogDocument,
  registerConnectionInCatalog,
  removeConnectionFromCatalog,
  replaceCatalogValue,
  setRoutesInCatalog,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { ConnectionTransientError } from "@t3tools/client-runtime/connection";

const PushRegistration = Schema.Struct({
  sessionId: Schema.String,
  connectionId: Schema.String,
});

export const DirectPushPreference = Schema.Struct({
  environmentId: EnvironmentId,
  enabled: Schema.Boolean,
  registrations: Schema.Array(PushRegistration),
});
export type DirectPushPreference = typeof DirectPushPreference.Type;

const PendingUnregister = Schema.Struct({
  target: BearerConnectionTarget,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  sessionId: Schema.String,
});
export type PendingUnregister = typeof PendingUnregister.Type;

export const withDirectPushFields = (schema: typeof ConnectionCatalogDocument) =>
  Schema.Struct({
    ...schema.fields,
    directPushPreferences: Schema.optionalKey(Schema.Array(DirectPushPreference)),
    pendingPushUnregisters: Schema.optionalKey(Schema.Array(PendingUnregister)),
  });
export type MobileConnectionCatalog = ReturnType<typeof withDirectPushFields>["Type"];

const pendingCredentialId = (sessionId: string) => `nuko-push-cleanup:${sessionId}`;

export class DirectPushStore extends Context.Service<
  DirectPushStore,
  {
    readonly read: Effect.Effect<
      {
        readonly preferences: ReadonlyArray<DirectPushPreference>;
        readonly pending: ReadonlyArray<PendingUnregister>;
      },
      ConnectionTransientError
    >;
    readonly endpoints: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<PendingUnregister>, ConnectionTransientError>;
    readonly update: (
      environmentId: EnvironmentId,
      update: (current: DirectPushPreference) => DirectPushPreference,
    ) => Effect.Effect<boolean, ConnectionTransientError>;
    readonly complete: (sessionId: string) => Effect.Effect<void, ConnectionTransientError>;
  }
>()("@t3tools/mobile/features/nuko/push/registrationStore/DirectPushStore") {}

export const isPairedDirectRoute = (route: {
  readonly target: { readonly _tag: string };
  readonly profile: { readonly _tag: string; readonly authorization?: string } | null;
}) =>
  route.target._tag === "BearerConnectionTarget" &&
  route.profile?._tag === "BearerConnectionProfile" &&
  route.profile.authorization === undefined;

function savedPushEndpoints(document: MobileConnectionCatalog, environmentId: EnvironmentId) {
  const registrations =
    document.directPushPreferences?.find((entry) => entry.environmentId === environmentId)
      ?.registrations ?? [];
  return registrations.flatMap(({ connectionId, sessionId }): ReadonlyArray<PendingUnregister> => {
    const target = document.targets.find(
      (candidate): candidate is BearerConnectionTarget =>
        candidate._tag === "BearerConnectionTarget" &&
        candidate.environmentId === environmentId &&
        candidate.connectionId === connectionId,
    );
    const profile = document.profiles.find((candidate) => candidate.connectionId === connectionId);
    return target !== undefined &&
      profile?._tag === "BearerConnectionProfile" &&
      profile.authorization === undefined
      ? [{ target, httpBaseUrl: profile.httpBaseUrl, wsBaseUrl: profile.wsBaseUrl, sessionId }]
      : [];
  });
}

function retainDroppedPushSessions(
  before: MobileConnectionCatalog,
  after: MobileConnectionCatalog,
  environmentId: EnvironmentId,
  replacedConnectionId?: string,
): MobileConnectionCatalog {
  const preference = before.directPushPreferences?.find(
    (entry) => entry.environmentId === environmentId,
  );
  if (preference === undefined) return after;
  const remainingTargets = after.targets.filter((target) => target.environmentId === environmentId);
  const remainingDirect = remainingTargets.some((target) =>
    isPairedDirectRoute({
      target,
      profile:
        target._tag === "BearerConnectionTarget"
          ? (after.profiles.find((profile) => profile.connectionId === target.connectionId) ?? null)
          : null,
    }),
  );
  const retained = [];
  const pending = [...(after.pendingPushUnregisters ?? [])];
  const credentials = [...after.credentials];
  for (const endpoint of savedPushEndpoints(before, environmentId)) {
    const { target, sessionId } = endpoint;
    const { connectionId } = target;
    if (
      connectionId !== replacedConnectionId &&
      remainingTargets.some(
        (target) =>
          target._tag === "BearerConnectionTarget" &&
          credentialConnectionId(target.connectionId) === connectionId,
      )
    ) {
      retained.push({ connectionId, sessionId });
      continue;
    }
    const stored = before.credentials.find((candidate) => candidate.connectionId === connectionId);
    if (stored === undefined) continue;
    if (pending.some((candidate) => candidate.sessionId === sessionId)) continue;
    const cleanupId = pendingCredentialId(sessionId);
    pending.push({
      ...endpoint,
      target: new BearerConnectionTarget({ ...target, connectionId: cleanupId }),
    });
    credentials.push({ connectionId: cleanupId, credential: stored.credential });
  }
  const preferences = (after.directPushPreferences ?? []).filter(
    (entry) => entry.environmentId !== environmentId,
  );
  if (remainingDirect) preferences.push({ ...preference, registrations: retained });
  return {
    ...after,
    directPushPreferences: preferences,
    pendingPushUnregisters: pending,
    credentials,
  };
}

export function withPushCatalogRetention() {
  return {
    registerConnectionInCatalog(
      document: MobileConnectionCatalog,
      registration: Parameters<typeof registerConnectionInCatalog>[1],
      routes: Parameters<typeof registerConnectionInCatalog>[2],
    ) {
      const replacedConnectionId =
        registration._tag === "BearerConnectionRegistration" &&
        !Equal.equals(
          registration.credential,
          document.credentials.find(
            (entry) => entry.connectionId === registration.target.connectionId,
          )?.credential,
        )
          ? registration.target.connectionId
          : undefined;
      return retainDroppedPushSessions(
        document,
        registerConnectionInCatalog(document, registration, routes),
        registration.target.environmentId,
        replacedConnectionId,
      );
    },
    setRoutesInCatalog(
      document: MobileConnectionCatalog,
      environmentId: EnvironmentId,
      routes: Parameters<typeof setRoutesInCatalog>[2],
    ) {
      return retainDroppedPushSessions(
        document,
        setRoutesInCatalog(document, environmentId, routes),
        environmentId,
      );
    },
    removeConnectionFromCatalog(
      document: MobileConnectionCatalog,
      environmentId: EnvironmentId,
      options?: Parameters<typeof removeConnectionFromCatalog>[2],
    ) {
      return retainDroppedPushSessions(
        document,
        removeConnectionFromCatalog(document, environmentId, options),
        environmentId,
      );
    },
  };
}

type PushCatalog = {
  readonly read: Effect.Effect<MobileConnectionCatalog, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: MobileConnectionCatalog) => MobileConnectionCatalog,
  ) => Effect.Effect<void, ConnectionTransientError>;
};

export const directPushStoreLayer = (catalog: PushCatalog) =>
  Layer.succeed(
    DirectPushStore,
    DirectPushStore.of({
      read: catalog.read.pipe(
        Effect.map((document) => ({
          preferences: document.directPushPreferences ?? [],
          pending: document.pendingPushUnregisters ?? [],
        })),
      ),
      endpoints: Effect.fn("DirectPushStore.endpoints")((environmentId) =>
        Effect.map(catalog.read, (document) => savedPushEndpoints(document, environmentId)),
      ),
      update: Effect.fn("DirectPushStore.update")(function* (environmentId, update) {
        let found = false;
        yield* catalog.update((document) => {
          if (
            !document.targets.some(
              (target) =>
                target.environmentId === environmentId &&
                target._tag === "BearerConnectionTarget" &&
                isPairedDirectRoute({
                  target,
                  profile:
                    document.profiles.find(
                      (profile) => profile.connectionId === target.connectionId,
                    ) ?? null,
                }),
            )
          )
            return document;
          found = true;
          const preferences = document.directPushPreferences ?? [];
          const current = preferences.find(
            (candidate) => candidate.environmentId === environmentId,
          ) ?? { environmentId, enabled: false, registrations: [] };
          return {
            ...document,
            directPushPreferences: replaceCatalogValue(
              preferences,
              (candidate) => candidate.environmentId,
              update(current),
            ),
          };
        });
        return found;
      }),
      complete: Effect.fn("DirectPushStore.complete")((sessionId) =>
        catalog.update((document) => ({
          ...document,
          pendingPushUnregisters: (document.pendingPushUnregisters ?? []).filter(
            (entry) => entry.sessionId !== sessionId,
          ),
          credentials: document.credentials.filter(
            (entry) => entry.connectionId !== pendingCredentialId(sessionId),
          ),
        })),
      ),
    }),
  );
