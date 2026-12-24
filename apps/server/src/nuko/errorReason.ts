const QUOTES_WHAT_IT_READ = /schema|parse|decode|encode|expected|actual/iu;
const LONGEST = 200;

export const nukoErrorReason = (error: unknown) => {
  const names: Array<string> = [];
  let text = "";
  let at = error;
  while (at !== null && at !== undefined && names.length < 8) {
    if (typeof at !== "object") {
      text = String(at);
      break;
    }
    const { _tag, name, message, cause, reason } = at as Record<string, unknown>;
    names.push(String(_tag ?? name ?? "Error"));
    if (typeof message === "string" && message !== "") text = message;
    at = cause ?? reason;
  }
  const line = text.split("\n")[0]!.slice(0, LONGEST);
  const chain = names.join(" < ");
  return line === "" || QUOTES_WHAT_IT_READ.test(`${chain} ${text}`) ? chain : `${chain}: ${line}`;
};
