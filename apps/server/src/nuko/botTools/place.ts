import {
  type NukoBotProject,
  type NukoBotToolRef,
  type NukoBotTools,
  type NukoBotToolsChange,
  nukoBotToolsEmpty,
  nukoSameProject,
  nukoSameToolRef,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { NukoBotToolsService } from "./tag.ts";

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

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
  if (Option.isNone(service)) return { tools: names, moved: [], replaced: {}, leftToHome: false };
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

/** The change an add makes from placed names: the names found, less the picks they replace. */
export const nukoPlacedAdd = (
  placed: {
    readonly tools: NukoBotTools;
    readonly replaced: NukoBotTools;
    readonly leftToHome: boolean;
  },
  home: NukoBotProject | undefined,
): NukoBotToolsChange => ({
  add: placed.tools,
  // A saved pick of a name found elsewhere is the stale one, so it goes in the same save.
  ...(nukoBotToolsEmpty(placed.replaced) ? {} : { remove: placed.replaced }),
  ...(placed.leftToHome ? { whenHome: home ?? null } : {}),
});

/** `given` placed again for the Bot as it is now: the add it makes, or why it can't be made. */
export const nukoPlaceAgain = (
  threadId: ThreadId,
  given: NukoBotTools,
  home: NukoBotProject | undefined,
): Effect.Effect<NukoBotToolsChange | string> =>
  nukoPlaceToolNames(given, { threadId }, home).pipe(
    Effect.map((placed) => nukoPlacedAdd(placed, home)),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
