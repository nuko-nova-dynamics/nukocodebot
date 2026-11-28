import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const BankId = Schema.String.check(Schema.isPattern(/^(?!\.{1,2}$)[^\s/\\]+$/u));
const BotBanks = Schema.Record(
  Schema.String,
  Schema.Struct({ own: BankId, archives: Schema.optional(Schema.Array(BankId)) }),
);

export const isBankId = Schema.is(BankId);
const decodeBotBanks = Schema.decodeUnknownOption(Schema.fromJsonString(BotBanks));

export interface MemoryConfig {
  readonly url: URL;
  readonly key?: Redacted.Redacted<string> | undefined;
  readonly shared?: string | undefined;
  readonly prefix?: string | undefined;
  readonly bots: ReadonlyMap<string, (typeof BotBanks.Type)[string]>;
  readonly reservedBanks: ReadonlySet<string>;
  readonly validBanks: boolean;
}

export function readMemoryConfig(
  env: NodeJS.ProcessEnv,
  warn?: (message: string) => void,
): MemoryConfig | undefined {
  const rawAddress = env.NUKO_HINDSIGHT_URL;
  if (rawAddress === undefined) return undefined;

  const rejectAddress = (reason: string) => {
    warn?.(`Ignoring NUKO_HINDSIGHT_URL because ${reason}.`);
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

  const key = env.NUKO_HINDSIGHT_API_KEY?.trim();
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
    key: key ? Redacted.make(key) : undefined,
    shared,
    prefix,
    bots,
    reservedBanks,
    validBanks,
  };
}

export const configuredMemory = readMemoryConfig(process.env, (message) =>
  process.emitWarning(message),
);
