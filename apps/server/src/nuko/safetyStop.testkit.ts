export type Entry = {
  readonly uuid: string;
  readonly parentUuid?: string | null;
  readonly compactMetadata?: object;
};

export const transcript = (...entries: ReadonlyArray<Entry>) =>
  entries.map((entry, index) => ({ parentUuid: entries[index - 1]?.uuid ?? null, ...entry }));

export const said = (uuid: string, more: object = {}) => ({
  uuid,
  type: "user",
  message: { role: "user", content: uuid },
  ...more,
});
export const attached = (uuid: string, attachment: object = { type: "prompt_snapshot" }) => ({
  uuid,
  type: "attachment",
  attachment,
});
export const answered = (
  uuid: string,
  content: object,
  id = uuid,
  stop_reason: string | null = "end_turn",
) => ({
  uuid,
  type: "assistant",
  message: { id, model: "claude-opus-5-6", content: [content], stop_reason },
});
export const called = (
  uuid: string,
  name: string,
  id = uuid,
  input: object = {},
  stop_reason = "tool_use",
) => answered(uuid, { type: "tool_use", id: `use-${uuid}`, name, input }, id, stop_reason);
export const returned = (uuid: string, call: string, more: object = {}) => ({
  uuid,
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: `use-${call}` }] },
  ...more,
});
export const refusal = (refusedMessageId = "refused") => [
  { uuid: "retry", type: "user", isMeta: true, refusalRetry: true, refusedMessageId },
  { uuid: "notice", type: "system", subtype: "model_refusal_no_fallback" },
  {
    uuid: "refusal",
    type: "assistant",
    refusedMessageId,
    message: { id: "refusal", model: "<synthetic>", content: [], stop_reason: "refusal" },
  },
];
export const boundary = {
  uuid: "boundary",
  type: "system",
  subtype: "compact_boundary",
  parentUuid: null,
};
