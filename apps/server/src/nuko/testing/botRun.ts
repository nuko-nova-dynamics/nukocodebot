import * as DateTime from "effect/DateTime";

/** Before any call a test makes, so the attestation counts the run's messages as earlier. */
const EARLIER = DateTime.makeUnsafe(-60_000);

/** Fields of a message Julio typed in the Bot's chat. */
const JULIO = { createdBy: "user", creationSource: "web" } as const;

/** A notification the server wrote into the Bot's thread, which is none of Julio's messages. */
export const NOTIFICATION = {
  createdBy: "system",
  creationSource: "server",
  role: "system",
  text: "A worker finished.",
} as const;

/**
 * A Bot run's records as the turn attestation reads them (`nukoAttestedTurn`): the message that
 * started the run, Julio's by default, and a steer of Julio's into it when `steer` is given.
 */
export const nukoTestBotRun = (input: {
  readonly threadId: string;
  readonly runId: string;
  readonly start?: Readonly<Record<string, unknown>>;
  readonly steer?: Readonly<Record<string, unknown>>;
}) => {
  const message = (id: string, fields: Readonly<Record<string, unknown>>) => ({
    id,
    role: "user",
    text: "",
    attachments: [],
    streaming: false,
    ...fields,
    threadId: input.threadId,
    runId: input.runId,
    createdAt: EARLIER,
    updatedAt: EARLIER,
  });
  const start = message(`${input.runId}:start`, input.start ?? JULIO);
  const steer =
    input.steer === undefined
      ? undefined
      : message(`${input.runId}:steer`, { ...JULIO, ...input.steer });
  const item = (messageId: string, inputIntent: string, ordinal: number) => ({
    type: "user_message",
    messageId,
    inputIntent,
    ordinal,
    startedAt: EARLIER,
  });
  return {
    messages: steer === undefined ? [start] : [start, steer],
    runs: [{ id: input.runId, ordinal: 1, startedAt: EARLIER, completedAt: null }],
    turnItems:
      steer === undefined
        ? [item(start.id, "turn_start", 1)]
        : [item(start.id, "turn_start", 1), item(steer.id, "steer", 2)],
  } as never;
};
