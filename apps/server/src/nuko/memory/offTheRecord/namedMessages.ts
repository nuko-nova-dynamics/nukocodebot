const plain = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export const firstWords = (text: string, count = 8): string => {
  const words = text.trim().split(/\s+/u);
  return words.length <= count ? words.join(" ") : `${words.slice(0, count).join(" ")}…`;
};

interface Said {
  readonly id: string;
  readonly text: string;
}

type Named<M> =
  | { readonly found: ReadonlyArray<M> }
  | { readonly found: null; readonly closest: ReadonlyArray<M> };

export const namedMessages = <M extends Said>(
  quote: string,
  newestFirst: ReadonlyArray<M>,
  inThisTurn: (message: M) => boolean,
): Named<M> => {
  const asked = plain(quote);
  if (asked === "") return { found: null, closest: newestFirst.slice(0, 3) };
  const startsLikeIt = newestFirst.filter(({ text }) => {
    const said = plain(text);
    return said !== "" && (said.startsWith(asked) || asked.startsWith(said));
  });
  const holdsIt = newestFirst.filter(({ text }) => ` ${plain(text)} `.includes(` ${asked} `));
  const matches = startsLikeIt.length > 0 ? startsLikeIt : holdsIt;
  if (matches.length === 0) return { found: null, closest: newestFirst.slice(0, 3) };
  const now = matches.filter(inThisTurn);
  const candidates = now.length > 0 ? now : matches;
  const sayTheSame = new Set(candidates.map(({ text }) => plain(text))).size === 1;
  return candidates.length === 1 || now.length > 0 || sayTheSame
    ? { found: candidates }
    : { found: null, closest: candidates.slice(0, 5) };
};
