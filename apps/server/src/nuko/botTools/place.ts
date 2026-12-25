import { type NukoBotProject, nukoSameProject } from "@t3tools/contracts/nuko/botProjects";
import {
  type NukoBotToolRef,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsEmpty,
  nukoSameToolRef,
} from "@t3tools/contracts/nuko/botTools";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { mcpFailure } from "../mcpHelpers.ts";
import { NukoBotToolsService } from "./tag.ts";

const failure = mcpFailure;

/**
 * The names with each one missing under its source saved from the one other source here that has
 * it; refused when several others have it, when a source that may have it can't be read, or when
 * the lookup can't run. Unchanged on a server without the lookup.
 */
export const nukoPlaceToolNames = Effect.fn("Nuko.placeToolNames")(function* (
  names: NukoBotTools,
  bot: Parameters<(typeof NukoBotToolsService.Service)["placeNames"]>[1],
  home: NukoBotProject | undefined,
) {
  const service = yield* Effect.serviceOption(NukoBotToolsService);
  if (Option.isNone(service))
    return { tools: names, moved: [], replaced: {}, leftToHome: false, nowhere: {} };
  const placed = yield* service.value
    .placeNames(names, bot)
    .pipe(
      Effect.mapError(() =>
        failure(
          "Nuko could not look up where these names are on this machine, so it saved none of them. Try again.",
        ),
      ),
    );
  if (placed.refusal !== null) return yield* failure(placed.refusal);
  // A skill found only in the home project comes along by itself, so it is not saved as a pick.
  const fromHome = (from: NukoBotToolRef["from"]) =>
    home !== undefined && from.kind === "project" && nukoSameProject(from.project, home);
  const toHome = placed.moved.filter((one) => one.kind === "skill" && fromHome(one.from));
  const skills = (placed.tools.skills ?? []).filter(
    (ref) => !(fromHome(ref.from) && toHome.some((one) => one.name === ref.name)),
  );
  const { skills: _skills, ...rest } = placed.tools;
  const tools: NukoBotTools = skills.length === 0 ? rest : { ...rest, skills };
  const notKept = (
    given: ReadonlyArray<NukoBotToolRef> | undefined,
    kept: ReadonlyArray<NukoBotToolRef> | undefined,
  ) => (given ?? []).filter((ref) => !(kept ?? []).some((other) => nukoSameToolRef(other, ref)));
  const replacedSkills = notKept(names.skills, tools.skills);
  const replacedServers = notKept(names.mcpServers, tools.mcpServers);
  return {
    tools,
    /** Names as given that were saved from elsewhere or left to the home, so a saved one is stale. */
    replaced: {
      ...(replacedSkills.length === 0 ? {} : { skills: replacedSkills }),
      ...(replacedServers.length === 0 ? {} : { mcpServers: replacedServers }),
    } satisfies NukoBotTools,
    /** Skills were left out because `home` gives them, which holds only while it is the home. */
    leftToHome: toHome.length > 0,
    nowhere: placed.nowhere,
    moved: placed.moved.map((one) =>
      toHome.includes(one)
        ? {
            ...one,
            note: `${one.where}, the Bot's home project. The Bot gets that project's skills without a pick, so it is not saved as one.`,
          }
        : one,
    ),
  };
});

/** An add as placed: the change it saves, where names were found, and those found nowhere. */
export interface NukoPlacedAdd {
  readonly change: NukoBotToolsChange;
  readonly moved: Effect.Success<ReturnType<typeof nukoPlaceToolNames>>["moved"];
  readonly nowhere: NukoBotTools;
}

/**
 * `given` placed for the Bot as it is now. The change saves the names where they were found and
 * drops the stale picks they replace, in one save; fails with why it can't be made.
 */
export const nukoPlaceAdd = (
  bot: Parameters<typeof nukoPlaceToolNames>[1],
  given: NukoBotTools,
  home: NukoBotProject | undefined,
): Effect.Effect<NukoPlacedAdd, OrchestratorMcpFailure> =>
  nukoPlaceToolNames(given, bot, home).pipe(
    Effect.map((placed) => ({
      change: {
        add: placed.tools,
        ...(nukoBotToolsEmpty(placed.replaced) ? {} : { remove: placed.replaced }),
        ...(placed.leftToHome ? { whenHome: home ?? null } : {}),
      },
      moved: placed.moved,
      nowhere: placed.nowhere,
    })),
  );
