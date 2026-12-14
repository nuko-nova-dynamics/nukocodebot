export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const recordOrEmpty = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};
