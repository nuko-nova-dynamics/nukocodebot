import { maskSecretsIn } from "../memory/secrets.ts";

const MOVE_HISTORY_LIMIT = 90_000;

function shortenedMessage(role: string, text: string, limit: number, keepStart: boolean) {
  const slice = (length: number) =>
    keepStart ? text.slice(0, length) : text.slice(text.length - length);
  const encode = (length: number) => JSON.stringify([role, slice(length).toWellFormed()]);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encode(middle).length <= limit) low = middle;
    else high = middle - 1;
  }
  const row = encode(low);
  return row.length <= limit ? row : undefined;
}

export function moveConversation(
  messages: ReadonlyArray<readonly [string, string]>,
  limit = MOVE_HISTORY_LIMIT,
) {
  const safe = messages.map(([role, raw]) => ({ role, ...maskSecretsIn(raw) }));
  const full = JSON.stringify(safe.map(({ role, text }) => [role, text]));
  const masked = safe.some((row) => row.masked > 0);
  if (full.length <= limit) return { conversation: full, omitted: 0, shortened: false, masked };
  const assignmentIndex = safe.findIndex(({ role }) => role === "User");
  const first = safe[assignmentIndex];
  const firstRow = first === undefined ? undefined : JSON.stringify([first.role, first.text]);
  // If the assignment alone is huge, reserve up to half the budget for the latest context.
  const assignmentBudget = messages.length === 1 ? limit - 2 : Math.floor((limit - 2) / 2);
  const assignment =
    first !== undefined && firstRow !== undefined && firstRow.length > assignmentBudget
      ? shortenedMessage(first.role, first.text, assignmentBudget, true)
      : firstRow;
  const rows: string[] = [];
  let size = 2 + (assignment?.length ?? 0);
  let shortened = assignment !== undefined && assignment !== firstRow;
  for (let index = safe.length - 1; index > assignmentIndex; index--) {
    const { role, text } = safe[index]!;
    const row = JSON.stringify([role, text]);
    const separator = rows.length > 0 || assignment !== undefined ? 1 : 0;
    if (size + separator + row.length > limit) {
      if (rows.length === 0) {
        const tail = shortenedMessage(role, text, limit - size - separator, false);
        if (tail !== undefined) {
          rows.push(tail);
          shortened = true;
        }
      }
      break;
    }
    rows.push(row);
    size += separator + row.length;
  }
  rows.reverse();
  if (assignment !== undefined) rows.unshift(assignment);
  return {
    conversation: `[${rows.join(",")}]`,
    omitted: messages.length - rows.length,
    shortened,
    masked,
  };
}
