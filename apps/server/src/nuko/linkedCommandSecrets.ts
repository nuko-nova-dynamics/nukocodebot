import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  isLongEnough,
  isUsableValue,
  OnePasswordReadError,
  readOnePasswordField,
} from "./linkedCommandOp.ts";
import { nukoBoxPeerMeta } from "./boxes/pairing.ts";
import { nukoLoginPath } from "./loginPath.ts";

const secretNamesCheck = Schema.makeFilter<Record<string, string>>(
  (record) => Object.keys(record).every((name) => /^[A-Z][A-Z0-9_]*$/u.test(name)),
  { expected: "uppercase environment variable names" },
);
const SecretReference = Schema.String.check(
  Schema.isMaxLength(2048),
  // A field may sit in a section: op://vault/item/field or op://vault/item/section/field.
  Schema.isPattern(/^op:\/\/[^/\r\n\0]+\/[^/\r\n\0]+(?:\/[^/\r\n\0]+){1,2}$/u),
);
export const LinkedSecretReferences = Schema.Record(Schema.String, SecretReference).check(
  Schema.isMaxProperties(8),
  secretNamesCheck,
);

const LinkedSecretValues = Schema.Record(
  Schema.String,
  Schema.String.check(Schema.makeFilter((value) => isLongEnough(value) && isUsableValue(value))),
).check(Schema.isMinProperties(1), Schema.isMaxProperties(8), secretNamesCheck);

const LINKED_SECRETS_META = "nuko-nova.com/linked-command-secrets";
export const NUKO_LINKED_SECRET_RUN = "t3_bot_linked_secret_run";

export const LinkedCommandSecrets = Context.Reference<
  Redacted.Redacted<typeof LinkedSecretValues.Type> | undefined
>("nuko/LinkedCommandSecrets", { defaultValue: () => undefined });

const secretFailure = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const resolveLinkedCommandSecrets = Effect.fn("Nuko.resolveLinkedCommandSecrets")(function* (
  references: typeof LinkedSecretReferences.Type,
) {
  const environment = { ...(yield* HostProcess.Environment), PATH: yield* nukoLoginPath() };
  const entries = yield* Effect.forEach(
    Object.entries(references),
    ([name, reference]) =>
      Effect.tryPromise({
        try: (signal) => readOnePasswordField(name, reference, environment, signal),
        catch: (cause) =>
          secretFailure(
            cause instanceof OnePasswordReadError
              ? cause.message
              : "The 1Password CLI could not read the reference.",
          ),
      }).pipe(Effect.map((value) => [name, value] as const)),
    { concurrency: 8 },
  );
  return Redacted.make(Object.fromEntries(entries));
});

// Tool arguments can enter thread history and trace spans. The peer reads values from request metadata.
export function nukoPeerToolParams(name: string, args: Record<string, unknown>) {
  const fiber = Fiber.getCurrent();
  const secrets = name === NUKO_LINKED_SECRET_RUN ? fiber?.getRef(LinkedCommandSecrets) : undefined;
  const meta = {
    ...(secrets === undefined ? {} : { [LINKED_SECRETS_META]: Redacted.value(secrets) }),
    // A child box's pairing code for its parent box (boxes/pairing.ts).
    ...nukoBoxPeerMeta(name),
  };
  return { name, arguments: args, ...(Object.keys(meta).length === 0 ? {} : { _meta: meta }) };
}

const decodeLinkedSecretValues = Schema.decodeUnknownOption(LinkedSecretValues);

export const readLinkedCommandSecrets = Effect.gen(function* () {
  const client = yield* Effect.serviceOption(McpSchema.McpServerClient);
  const metadata = client._tag === "Some" ? client.value.requestMetadata : undefined;
  const decoded = decodeLinkedSecretValues(metadata?.[LINKED_SECRETS_META]);
  if (decoded._tag === "None") {
    return yield* secretFailure("The linked command did not receive valid 1Password secrets.");
  }
  return decoded.value;
});
