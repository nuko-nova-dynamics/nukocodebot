import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type NukoOwner } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import { planScopedSettingsPatch } from "../components/settings/scopedSettings";
import { resolveSettingsScope } from "../components/settings/settingsScope";
import { nukoOwnerMixed } from "./nukoOwnerMixed";

const environment = (id: string, nukoOwner: NukoOwner) => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  connection: { phase: "connected" as const },
  serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, nukoOwner } },
});

describe("owner settings across all environments", () => {
  it("changes only the edited field on each target", () => {
    const targets = [
      environment("Laptop", { name: "Alex", pronouns: "he" }),
      environment("Server", { name: "", pronouns: "they" }),
    ];
    const all = resolveSettingsScope({}, [], targets);
    const owners = (patch: Parameters<typeof planScopedSettingsPatch>[2]) =>
      planScopedSettingsPatch(all, targets, patch).serverWrites.map(
        (write, index) =>
          applyServerSettingsPatch(targets[index]!.serverConfig.settings, write.patch).nukoOwner,
      );

    // The patches NukoOwnerSettings sends for a name edit and a pronoun pick.
    expect(owners({ nukoOwner: { name: "Alex" } })).toEqual([
      { name: "Alex", pronouns: "he" },
      { name: "Alex", pronouns: "they" },
    ]);
    expect(owners({ nukoOwner: { pronouns: "she" } })).toEqual([
      { name: "Alex", pronouns: "she" },
      { name: "", pronouns: "she" },
    ]);
  });

  it("shows a field as Mixed only when that field differs", () => {
    const mixed = (...owners: ReadonlyArray<NukoOwner>) =>
      nukoOwnerMixed(
        owners.map((owner, index) => environment(`Machine ${index}`, owner).serverConfig),
      );
    expect(mixed({ name: "Alex", pronouns: "he" }, { name: "Alex", pronouns: "they" })).toEqual({
      name: false,
      pronouns: true,
      timeZone: false,
    });
    expect(mixed({ name: "Alex", pronouns: "she" }, { name: "Maria", pronouns: "she" })).toEqual({
      name: true,
      pronouns: false,
      timeZone: false,
    });
    expect(mixed({ name: "Alex", pronouns: "she" }, { name: "Alex", pronouns: "she" })).toEqual({
      name: false,
      pronouns: false,
      timeZone: false,
    });
    expect(
      mixed(
        { name: "Alex", pronouns: "she", timeZone: "Europe/Madrid" },
        { name: "Alex", pronouns: "she", timeZone: "America/New_York" },
      ),
    ).toEqual({ name: false, pronouns: false, timeZone: true });
  });
});
