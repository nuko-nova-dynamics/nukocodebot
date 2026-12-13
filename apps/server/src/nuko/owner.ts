import { DEFAULT_NUKO_OWNER, type NukoOwner, setNukoBotTurnOwnerName } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { setNukoOwnerWords } from "@t3tools/provider-core/server/orchestrationInstructions";

import { ServerSettingsService } from "../serverSettings.ts";

// Who the Bots work for, from ServerSettings.nukoOwner. Model-facing text names the owner with
// tokens (below), rendered where the text leaves the server: session rules and MCP tool lists.

let current: NukoOwner = DEFAULT_NUKO_OWNER;
const listeners = new Set<(owner: NukoOwner) => void>();

export const nukoOwner = (): NukoOwner => current;

export const setNukoOwner = (owner: NukoOwner): void => {
  if (
    owner.name === current.name &&
    owner.pronouns === current.pronouns &&
    owner.timeZone === current.timeZone
  )
    return;
  current = owner;
  for (const listener of listeners) listener(owner);
};

/**
 * Sets the owner and returns a function that puts the previous one back. Tests use it as
 * `beforeEach(() => swapNukoOwner(JULIO_OWNER))`, which restores after each test.
 */
export const swapNukoOwner = (owner: NukoOwner): (() => void) => {
  const previous = current;
  setNukoOwner(owner);
  return () => setNukoOwner(previous);
};

/**
 * The owner a legacy install from before the owner setting really is: Julio's, in Miami. Only
 * the legacy migration and legacy-text recognition use it. Everything else uses the configured
 * owner; a fresh install never becomes this.
 */
export const JULIO_OWNER: NukoOwner = {
  name: "Julio",
  pronouns: "he",
  timeZone: "America/New_York",
};

/** This machine's time zone, read once at startup. */
export const SERVER_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

const isKnownTimeZone = (zone: string): boolean => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

/**
 * The owner's time zone: the configured one when it is a real IANA name, else this machine's.
 * An unset owner has no configured zone, so it follows the machine.
 */
export const nukoOwnerTimeZone = (who: NukoOwner = current): string => {
  const configured = who.timeZone?.trim();
  return configured !== undefined && configured !== "" && isKnownTimeZone(configured)
    ? configured
    : SERVER_TIME_ZONE;
};

/** Each owner change, starting from the current owner. */
export const nukoOwnerChanges: Stream.Stream<NukoOwner> = Stream.callback<NukoOwner>(
  Effect.fnUntraced(function* (queue) {
    const listener = (owner: NukoOwner) => void Queue.offerUnsafe(queue, owner);
    yield* Effect.acquireRelease(
      Effect.sync(() => listeners.add(listener)),
      () => Effect.sync(() => listeners.delete(listener)),
    );
    listener(current);
  }),
);

/** Keeps the owner current with ServerSettings. */
const nukoOwnerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const changes = yield* settings.subscribeChanges;
    setNukoOwner(
      yield* settings.getSettings.pipe(
        Effect.map((loaded) => loaded.nukoOwner),
        Effect.orElseSucceed(() => current),
      ),
    );
    yield* changes.pipe(
      Stream.runForEach((next) => Effect.sync(() => setNukoOwner(next.nukoOwner))),
      Effect.forkScoped,
    );
  }),
);

/** The settings layer, with the owner following it from the moment settings load. */
export const withNukoOwner = <A, E, R>(
  settings: Layer.Layer<A | ServerSettingsService, E, R>,
): Layer.Layer<A | ServerSettingsService, E, R> =>
  nukoOwnerLayer.pipe(Layer.provideMerge(settings));

const PRONOUNS = {
  he: { they: "he", them: "him", their: "his", theirs: "his", themselves: "himself" },
  she: { they: "she", them: "her", their: "her", theirs: "hers", themselves: "herself" },
  they: { they: "they", them: "them", their: "their", theirs: "theirs", themselves: "themselves" },
} as const;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Words for the owner. An unset name reads "the user", with they pronouns. */
export const ownerWords = (who: NukoOwner = current) => {
  const name = who.name === "" ? "the user" : who.name;
  const pronouns = PRONOUNS[who.name === "" ? "they" : who.pronouns];
  return {
    name,
    Name: capitalize(name),
    possessive: `${name}'s`,
    Possessive: `${capitalize(name)}'s`,
    modifier: who.name === "" ? "user" : name,
    ...pronouns,
    They: capitalize(pronouns.they),
    Their: capitalize(pronouns.their),
    /** Agrees with the pronoun: `verb("decides", "decide")` after "he" or "she", or "they". */
    verb: (singular: string, plural: string) => (pronouns.they === "they" ? plural : singular),
  };
};

// The standing Bot messages guidance every T3 thread's provider gets (provider-core's
// orchestration instructions) names the owner through this, read each time it is built.
setNukoOwnerWords(() => ownerWords());
// The sender line on a Bot's message to a worker ("acting for Julio", "in a turn Julio started"),
// which that guidance quotes, names the owner the same way.
setNukoBotTurnOwnerName(() => ownerWords().name);

// Text that leaves the server names the owner with tokens, rendered by renderOwnerText:
// {{owner}} {{Owner}} {{owner's}} {{Owner's}} {{they}} {{They}} {{them}} {{their}} {{Their}}
// {{theirs}} {{themselves}}, {{verb:decides|decide}} after a pronoun, and {{owner-modifier}}
// before a noun ("future Julio turns", "future user turns").
const WORD_TOKENS = {
  owner: "name",
  Owner: "Name",
  "owner's": "possessive",
  "Owner's": "Possessive",
  "owner-modifier": "modifier",
  they: "they",
  They: "They",
  them: "them",
  their: "their",
  Their: "Their",
  theirs: "theirs",
  themselves: "themselves",
} as const satisfies Record<string, Exclude<keyof ReturnType<typeof ownerWords>, "verb">>;
const TOKEN = new RegExp(
  `\\{\\{(?:verb:([^|}]*)\\|([^}]*)|(${Object.keys(WORD_TOKENS).join("|")}))\\}\\}`,
  "gu",
);

export const hasOwnerTokens = (text: string): boolean => new RegExp(TOKEN.source, "u").test(text);

export const renderOwnerText = (text: string, who: NukoOwner = current): string => {
  if (!text.includes("{{")) return text;
  const words = ownerWords(who);
  return text.replace(TOKEN, (_match, singular?: string, plural?: string, word?: string) =>
    word === undefined
      ? words.verb(singular ?? "", plural ?? "")
      : words[WORD_TOKENS[word as keyof typeof WORD_TOKENS]],
  );
};

/**
 * The owner's name as a pattern for `/iu`: escaped, any whitespace, apostrophe and hyphen variant,
 * so it matches text before and after standingGuard's normalizeTypography. A letter is lowercased
 * only to one code point ("julio"); "İ" stays, since its "i̇" never matches "İ".
 * Unset, it never matches: "the user" is ordinary prose ("after the user check completes").
 */
const ownerNameSource = (who: NukoOwner = current): string =>
  who.name === ""
    ? "(?!)"
    : Array.from(who.name, (char) => {
        const lower = char.toLowerCase();
        return Array.from(lower).length === 1 ? lower : char;
      })
        .join("")
        .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
        .replace(/\s+/gu, String.raw`\s+`)
        .replace(/['\u2018\u2019\u201B\u2032\u02BC]/gu, "['\u2018\u2019\u201B\u2032\u02BC]")
        .replace(/[-\u2010-\u2015]/gu, String.raw`[-\u2010-\u2015]`);

/**
 * Ends the owner's name in a pattern (needs `/u`): not before a letter, digit, mark or "_" ("林2",
 * "Julio_ops", "Julioé" are other names); end of text, space, punctuation ("。") and symbols end it.
 * U+02BC counts as an apostrophe ("Julioʼs"), as in ownerNameSource.
 */
export const OWNER_NAME_END = String.raw`(?!(?!ʼ)[\p{L}\p{N}\p{M}_])`;

export const ownerRegExp = (build: (name: string) => RegExp): (() => RegExp) => {
  let builtFor: string | undefined;
  let built: RegExp | undefined;
  return () => {
    const name = ownerNameSource();
    if (built === undefined || name !== builtFor) {
      built = build(name);
      builtFor = name;
    }
    return built;
  };
};

/** Every string in a JSON value (such as a tool's input schema), rendered for this owner. */
export const renderOwnerJson = <A>(value: A, who: NukoOwner = current): A => {
  if (typeof value === "string") return renderOwnerText(value, who) as A;
  if (Array.isArray(value)) return value.map((item) => renderOwnerJson(item, who)) as A;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, renderOwnerJson(item, who)]),
    ) as A;
  }
  return value;
};

/**
 * Whether text is the template itself or the template as rendered for an owner Nuko has issued it
 * for: Julio (installs from before the owner setting), no owner yet ("the user"), or today's owner.
 * Any other text, even one that differs only in the name, was edited.
 */
export const isRenderedForKnownOwner = (text: string, template: string): boolean =>
  text === template ||
  [JULIO_OWNER, DEFAULT_NUKO_OWNER, current].some((who) => renderOwnerText(template, who) === text);
