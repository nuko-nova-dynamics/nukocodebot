import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  NUKO_OPTIONAL_SERVICES_WS_METHODS,
  type NukoOptionalServices,
} from "@t3tools/contracts/nuko/optionalServices";
import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentRpcQueryAtomFamily } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useGT, useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { SettingsRow, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Badge } from "../components/ui/badge";
import { useServerConfigs } from "../state/entities";
import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";

/** Asked again each time the section opens, so a sign-in made since the app connected shows. */
const optionalServicesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:nuko:optional-services",
  tag: NUKO_OPTIONAL_SERVICES_WS_METHODS.get,
  staleTimeMs: 0,
});
const optionalServicesAtom = environmentAtomList(
  "web-nuko-optional-services",
  (environmentId: EnvironmentId) => optionalServicesQuery({ environmentId, input: {} }),
);

const GUIDE_URL =
  "https://github.com/nuko-nova-dynamics/nukocodebot/blob/main/docs/nuko/getting-started.md";

type ServiceKey = "sharedMemory" | "onePassword" | "instabox" | "modelProxy";

const SERVICES = [
  {
    key: "sharedMemory",
    search: "nuko-optional-shared-memory",
    anchor: "shared-bot-memory",
    without: msg(
      "Without it, Bots can't remember anything across chats and keep lasting facts in their own notes.",
    ),
  },
  {
    key: "onePassword",
    search: "nuko-optional-1password",
    anchor: "1password",
    without: msg("Without it, Bots can't read or save secrets by name."),
  },
  {
    key: "instabox",
    search: "nuko-optional-instabox",
    anchor: "instabox-worker-boxes",
    without: msg("Without it, workers run only on this machine."),
  },
  {
    key: "modelProxy",
    search: "nuko-optional-model-proxy",
    anchor: "model-proxy-cliproxyapi",
    without: msg(
      "Without it, agents use their own sign-ins. A proxy set in an agent's own config, such as CODEX_HOME, doesn't show here.",
    ),
  },
] as const satisfies ReadonlyArray<{
  key: ServiceKey;
  search: string;
  anchor: string;
  without: string;
}>;

type ServiceStatus = "on" | "off" | "needs-setup";

/** A target's status for the service, or null when its server is too old to say. */
export const nukoServiceStatus = (
  key: ServiceKey,
  services: NukoOptionalServices | undefined,
): ServiceStatus | null => {
  if (services === undefined) return null;
  // A server from before the proxy moved to the server reads it as unknown, not as off.
  const on = (services as Partial<NukoOptionalServices>)[key];
  if (on === undefined) return null;
  if (on) return "on";
  return key === "sharedMemory" && services.sharedMemoryMissing !== undefined
    ? "needs-setup"
    : "off";
};

/**
 * Settings → Threads → Optional services: which of Nuko's optional services this machine has
 * configured, what changes without each, and where the guide covers it.
 */
export function NukoOptionalServicesSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const targets = useSettingsScope().targets;
  const configs = useServerConfigs();
  // Only servers that report the section are asked; older ones have no such request.
  const asked = targets
    .map((target) => target.environmentId as EnvironmentId)
    .filter(
      (environmentId) =>
        configs.get(environmentId)?.environment.capabilities.nukoOptionalServices !== undefined,
    );
  const answers = useAtomValue(optionalServicesAtom(environmentIdsKey(asked)));
  const fresh = new Map(
    asked.flatMap((environmentId, index) => {
      const answer = answers[index];
      return answer === undefined || !AsyncResult.isSuccess(answer)
        ? []
        : [[environmentId, answer.value] as const];
    }),
  );
  const reported = targets.flatMap((target) => {
    const services =
      fresh.get(target.environmentId) ??
      configs.get(target.environmentId as EnvironmentId)?.environment.capabilities
        .nukoOptionalServices;
    return services === undefined ? [] : [{ target, services }];
  });
  // Servers from before this section say nothing, so it stays hidden for them.
  if (reported.length === 0) return null;

  const label = (key: ServiceKey, status: ServiceStatus) =>
    status === "on"
      ? gt({ context: "an optional service's status" })`Set up`
      : status === "needs-setup"
        ? gt({ context: "an optional service's status" })`Needs setup`
        : key === "modelProxy"
          ? gt({ context: "an optional service's status" })`Not detected`
          : gt({ context: "an optional service's status" })`Not set up`;
  const missing = (services: NukoOptionalServices) =>
    services.sharedMemoryMissing === "banks"
      ? gt`Its memory banks are missing; the guide's memory section lists them.`
      : services.sharedMemoryMissing === "saver"
        ? gt`Honcho alone doesn't save what a Bot is asked to remember; add Hindsight or Graphiti.`
        : null;

  return (
    <SettingsSection id="optional-services" title={gt`Optional services`}>
      {SERVICES.map((service) => {
        const statuses = reported.flatMap(({ target, services }) => {
          const status = nukoServiceStatus(service.key, services);
          return status === null ? [] : [{ label: target.label, status, services }];
        });
        const allSame = statuses.every((status) => status.status === statuses[0]?.status);
        const why =
          service.key === "sharedMemory" && allSame && statuses[0]?.status === "needs-setup"
            ? missing(statuses[0].services)
            : null;
        return (
          <SettingsRow
            key={service.key}
            {...setting(service.search)}
            description={
              <>
                {why === null ? m(service.without) : why}{" "}
                <a
                  href={`${GUIDE_URL}#${service.anchor}`}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  {gt`Set-up guide`}
                </a>
                {allSame
                  ? null
                  : ` ${statuses.map((status) => `${status.label}: ${label(service.key, status.status)}`).join(" · ")}`}
              </>
            }
            control={
              statuses.length === 0 ? null : allSame ? (
                <Badge
                  size="sm"
                  variant={
                    statuses[0]?.status === "on"
                      ? "success"
                      : statuses[0]?.status === "needs-setup"
                        ? "warning"
                        : "outline"
                  }
                >
                  {label(service.key, statuses[0]?.status ?? "off")}
                </Badge>
              ) : (
                <Badge size="sm" variant="outline">
                  {gt({ context: "values differ across targets" })`Mixed`}
                </Badge>
              )
            }
          />
        );
      })}
    </SettingsSection>
  );
}
