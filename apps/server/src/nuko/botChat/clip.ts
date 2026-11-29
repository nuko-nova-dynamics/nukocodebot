/**
 * Cuts text to `limit` UTF-16 code units, the length schemas count, ending with "…". A surrogate
 * pair is never split, so an emoji at the cut goes whole.
 */
export const nukoClip = (text: string, limit: number) => {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  let end = limit - 1;
  const last = trimmed.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${trimmed.slice(0, end)}…`;
};
