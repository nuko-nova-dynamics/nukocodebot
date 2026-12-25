import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as McpSchema from "effect/ai/McpSchema";

/** The internal peer tool that hands a box a new child box to link. */
export const NUKO_PEER_BOX_ATTACH = "t3_peer_box_attach";

const PAIRING_META = "nuko-nova.com/box-pairing-code";

/**
 * The child box's pairing code for one `t3_peer_box_attach` call. It travels in the request's
 * metadata, never in the tool's arguments, which can reach trace spans and thread history.
 */
export const BoxPairingCode = Context.Reference<Redacted.Redacted<string> | undefined>(
  "nuko/boxes/BoxPairingCode",
  { defaultValue: () => undefined },
);

/** The `_meta` entries a peer call carries for `name`. */
export const nukoBoxPeerMeta = (name: string): Record<string, string> => {
  if (name !== NUKO_PEER_BOX_ATTACH) return {};
  const code = Fiber.getCurrent()?.getRef(BoxPairingCode);
  return code === undefined ? {} : { [PAIRING_META]: Redacted.value(code) };
};

/** On the box: the pairing code the owner sent with this request, or null. */
export const readBoxPairingCode = Effect.gen(function* () {
  const client = yield* Effect.serviceOption(McpSchema.McpServerClient);
  const value = client._tag === "Some" ? client.value.requestMetadata?.[PAIRING_META] : undefined;
  return typeof value === "string" && value.length > 10 ? value : null;
});
