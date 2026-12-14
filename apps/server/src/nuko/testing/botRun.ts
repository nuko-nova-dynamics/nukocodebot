import * as DateTime from "effect/DateTime";

/** Before any call a test makes, so the attestation counts the run's messages as earlier. */
const EARLIER = DateTime.makeUnsafe(-60_000);

/** Fields of a message the owner typed in the Bot's chat. */
const OWNER = { createdBy: "user", creationSource: "web" } as const;

/**
 * A Bot run's records as `nukoAttestedTurn` reads them, plus the owner's steer when given. `start`: a
 * message's fields (the owner's by default); "notification", a server-dispatched wake (the agent's
 * message, whose notification item the query leaves out); or null, so his steer is the only one.
 */
export const nukoTestBotRun = (input: {
  readonly threadId: string;
  readonly runId: string;
  readonly start?: Readonly<Record<string, unknown>> | "notification" | null;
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
  const item = (type: string, messageId: string, inputIntent: string, ordinal: number) => ({
    type,
    messageId,
    inputIntent,
    ordinal,
    startedAt: EARLIER,
  });
  // A message and its timeline item, which names the message by its id.
  const part = (
    type: string,
    inputIntent: string,
    ordinal: number,
    fields: Readonly<Record<string, unknown>>,
  ) => {
    const sent = message(`${input.runId}:${inputIntent}`, fields);
    return { message: sent, item: item(type, sent.id as string, inputIntent, ordinal) };
  };
  const start =
    input.start === null
      ? undefined
      : input.start === "notification"
        ? part("notification", "turn_start", 1, {
            createdBy: "agent",
            creationSource: "provider",
            text: "Background task completed.",
          })
        : part("user_message", "turn_start", 1, input.start ?? OWNER);
  const steer =
    input.steer === undefined
      ? undefined
      : part("user_message", "steer", 2, { ...OWNER, ...input.steer });
  const parts = [start, steer].filter((part) => part !== undefined);
  return {
    messages: parts.map((part) => part.message),
    runs: [{ id: input.runId, ordinal: 1, startedAt: EARLIER, completedAt: null }],
    // The attestation asks only for user-message items.
    turnItems: parts.map((part) => part.item).filter((item) => item.type === "user_message"),
  } as never;
};
