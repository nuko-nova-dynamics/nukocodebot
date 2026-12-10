import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const BankId = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^\s/\\]+$/u));
const BotBanks = Schema.Record(
  Schema.String,
  Schema.Struct({ own: BankId, archives: Schema.optional(Schema.Array(BankId)) }),
);

export const isBankId = Schema.is(BankId);
const decodeBotBanks = Schema.decodeUnknownOption(Schema.fromJsonString(BotBanks));

/** Hindsight: facts, decisions, and what a bot did and learned. */
export interface MemoryConfig {
  readonly url: URL;
  readonly key?: Redacted.Redacted<string> | undefined;
  readonly shared?: string | undefined;
  readonly prefix?: string | undefined;
  readonly bots: ReadonlyMap<string, (typeof BotBanks.Type)[string]>;
  readonly reservedBanks: ReadonlySet<string>;
  readonly validBanks: boolean;
}

/** Honcho: a model of the owner, built from their conversations with every bot. */
export interface HonchoConfig {
  readonly url: URL;
  readonly key?: Redacted.Redacted<string> | undefined;
  readonly workspace: string;
  /** NUKO_HONCHO_USER_PEER; unset, the peer comes from the owner's name (honchoOwnerPeer). */
  readonly userPeer?: string | undefined;
}

/** Graphiti: what changed and when, as facts with the dates they held. */
export interface GraphitiConfig {
  readonly url: URL;
  readonly key?: Redacted.Redacted<string> | undefined;
}

export interface MemorySettings {
  readonly hindsight?: MemoryConfig | undefined;
  readonly honcho?: HonchoConfig | undefined;
  readonly graphiti?: GraphitiConfig | undefined;
}

function readServiceUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  warn: ((message: string) => void) | undefined,
) {
  const rawAddress = env[name];
  if (rawAddress === undefined) return undefined;

  const rejectAddress = (reason: string) => {
    warn?.(`Ignoring ${name} because ${reason}.`);
    return undefined;
  };

  const address = rawAddress.trim();
  const url = URL.parse(address);
  if (url === null) return rejectAddress("it is not a valid URL");
  if (!/^https?:\/\//iu.test(address))
    return rejectAddress("it must start with http:// or https://");
  if (url.username || url.password) return rejectAddress("it contains credentials");
  if (address.includes("?") || address.includes("#")) {
    return rejectAddress("it contains a query or fragment");
  }
  url.pathname = url.pathname.replace(/\/*$/u, "/");
  return url;
}

const readKey = (value: string | undefined) => {
  const key = value?.trim();
  return key ? Redacted.make(key) : undefined;
};

export function readMemoryConfig(
  env: NodeJS.ProcessEnv,
  warn?: (message: string) => void,
): MemoryConfig | undefined {
  const url = readServiceUrl(env, "NUKO_HINDSIGHT_URL", warn);
  if (url === undefined) return undefined;

  const shared = env.NUKO_HINDSIGHT_SHARED_BANK?.trim() || undefined;
  const prefix = env.NUKO_HINDSIGHT_BANK_PREFIX?.trim() || undefined;
  const configured = decodeBotBanks(env.NUKO_HINDSIGHT_BOT_BANKS ?? "{}");
  const bots = new Map(configured._tag === "Some" ? Object.entries(configured.value) : []);
  const owners = new Set([...bots.values()].map(({ own }) => own));
  const validBanks =
    configured._tag === "Some" &&
    owners.size === bots.size &&
    (shared === undefined || (isBankId(shared) && !owners.has(shared))) &&
    [...bots.values()].every(({ archives }) =>
      (archives ?? []).every((bank) => bank !== shared && !owners.has(bank)),
    );

  const reservedBanks = new Set(owners);
  if (shared !== undefined) reservedBanks.add(shared);
  for (const { archives } of bots.values()) {
    for (const bank of archives ?? []) reservedBanks.add(bank);
  }
  return {
    url,
    key: readKey(env.NUKO_HINDSIGHT_API_KEY),
    shared,
    prefix,
    bots,
    reservedBanks,
    validBanks,
  };
}

/** Honcho names peers and sessions with letters, digits, `_` and `-`. */
const isHonchoName = (value: string) => /^[A-Za-z0-9_-]{1,100}$/u.test(value);

export function readHonchoConfig(
  env: NodeJS.ProcessEnv,
  warn?: (message: string) => void,
): HonchoConfig | undefined {
  const url = readServiceUrl(env, "NUKO_HONCHO_URL", warn);
  if (url === undefined) return undefined;
  const workspace = env.NUKO_HONCHO_WORKSPACE?.trim() || "nuko";
  const userPeer = env.NUKO_HONCHO_USER_PEER?.trim() || undefined;
  for (const [name, value] of [
    ["NUKO_HONCHO_WORKSPACE", workspace],
    ["NUKO_HONCHO_USER_PEER", userPeer],
  ] as const) {
    if (value !== undefined && !isHonchoName(value)) {
      warn?.(`Ignoring NUKO_HONCHO_URL because ${name} may hold only letters, digits, _ and -.`);
      return undefined;
    }
  }
  return { url, key: readKey(env.NUKO_HONCHO_API_KEY), workspace, userPeer };
}

/**
 * The owner's Honcho peer when NUKO_HONCHO_USER_PEER is unset: their name in lowercase with only
 * the characters Honcho allows ("Julio" is "julio"), or "owner" while no name is set.
 */
export const honchoOwnerPeer = (ownerName: string): string =>
  ownerName
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, "-")
    .replace(/[^a-z0-9_-]+/gu, "")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 100) || "owner";

export function readGraphitiConfig(
  env: NodeJS.ProcessEnv,
  warn?: (message: string) => void,
): GraphitiConfig | undefined {
  const url = readServiceUrl(env, "NUKO_GRAPHITI_URL", warn);
  return url === undefined ? undefined : { url, key: readKey(env.NUKO_GRAPHITI_API_KEY) };
}

export const configuredMemory = readMemoryConfig(process.env, (message) =>
  process.emitWarning(message),
);
const configuredHoncho = readHonchoConfig(process.env, (message) => process.emitWarning(message));
const configuredGraphiti = readGraphitiConfig(process.env, (message) =>
  process.emitWarning(message),
);
export const configuredSettings: MemorySettings = {
  hindsight: configuredMemory,
  honcho: configuredHoncho,
  graphiti: configuredGraphiti,
};

/** No shared memory engine is set up, so a Bot has only its notes. */
export const sharedMemoryOff = (settings: MemorySettings) =>
  settings.hindsight === undefined &&
  settings.honcho === undefined &&
  settings.graphiti === undefined;

/** What `t3_bot_memory_read` adds when this machine has no shared memory. */
export const nukoSharedMemoryNotice = (settings: MemorySettings = configuredSettings) =>
  sharedMemoryOff(settings)
    ? { sharedMemory: "Off on this machine. Keep lasting facts in your notes (t3_bot_note_write)." }
    : {};
