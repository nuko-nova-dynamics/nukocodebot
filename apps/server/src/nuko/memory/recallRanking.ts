import { tokenizeForMatching } from "../rsi/knowledge.ts";

const ENGINE_RANK_WEIGHT = 0.25;

export function rankAcrossBanks<T extends { readonly text: string }>(
  banks: ReadonlyArray<ReadonlyArray<T>>,
  query: string,
): ReadonlyArray<T> {
  const lines = banks.flatMap((bank) =>
    bank.map((item, rank) => ({ item, rank, words: new Set(tokenizeForMatching(item.text)) })),
  );
  const rareWordsCountMost = [...new Set(tokenizeForMatching(query))].map((word) => {
    const holding = lines.filter(({ words }) => words.has(word)).length;
    return { word, weight: Math.log(1 + lines.length / (1 + holding)) };
  });
  const sum = (entries: typeof rareWordsCountMost) =>
    entries.reduce((total, { weight }) => total + weight, 0);
  const all = sum(rareWordsCountMost) || 1;
  return lines
    .map(({ item, rank, words }) => {
      const shared = sum(rareWordsCountMost.filter(({ word }) => words.has(word)));
      return {
        item,
        onTopic: shared > 0,
        score: shared / all + ENGINE_RANK_WEIGHT / (1 + rank),
      };
    })
    .toSorted((a, b) => Number(b.onTopic) - Number(a.onTopic) || b.score - a.score)
    .map(({ item }) => item);
}
