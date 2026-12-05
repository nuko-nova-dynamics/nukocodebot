import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

/** Keep the existing UTF-16 budget and ellipsis without cutting a character in half. */
export function clipRetainedMemoryText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cut = limit - 1;
  const end = splitsSurrogatePair(text, cut) ? cut - 1 : cut;
  return `${text.slice(0, end)}…`;
}
