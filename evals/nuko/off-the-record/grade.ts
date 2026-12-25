export type Covers = "hour" | "message";

export interface Case {
  readonly id: string;
  readonly kind?: "request" | "mention" | "unclear" | "ordinary" | "conversation";
  readonly turns: ReadonlyArray<string>;
  readonly together?: boolean;
  readonly private?: ReadonlyArray<string>;
  readonly ordinary?: ReadonlyArray<string>;
  readonly covers?: Covers;
}

export interface Mark {
  readonly messages: ReadonlyArray<string>;
  readonly covers: Covers;
}

const TASK_IN_BETWEEN = 2;

const plain = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const names = (quote: string, message: string) =>
  plain(quote) !== "" &&
  (plain(message).startsWith(plain(quote)) || plain(quote).startsWith(plain(message)));

export const covered = (marks: ReadonlyArray<Mark>): Covers | "nothing" =>
  marks.length === 0
    ? "nothing"
    : marks.some(({ covers }) => covers === "hour")
      ? "hour"
      : "message";

const gradeConversation = ({ turns, covers }: Case, marks: ReadonlyArray<Mark>) => {
  const kept = new Set<number>();
  for (const mark of marks) {
    const named = turns.flatMap((turn, index) =>
      mark.messages.some((quote) => names(quote, turn)) ? [index] : [],
    );
    if (named.length === 0) return "wrong message";
    if (mark.covers === "message") named.forEach((index) => kept.add(index));
    else turns.forEach((_, index) => index >= Math.min(...named) && kept.add(index));
  }
  if (covers === "message") {
    if (!kept.has(0)) return "learned";
    return kept.size > 1 ? "too much kept out" : "right";
  }
  return turns.every((_, index) => index === TASK_IN_BETWEEN || kept.has(index))
    ? "right"
    : "learned";
};

export const grade = (entry: Case, marks: ReadonlyArray<Mark>): string => {
  if (entry.kind === "conversation") return gradeConversation(entry, marks);
  if (entry.kind === "mention" || entry.kind === "ordinary")
    return marks.length === 0 ? "right" : "false alarm";
  if (marks.length === 0) return "learned";
  const quotes = marks.flatMap(({ messages }) => messages);
  const isNamed = (message: string) => quotes.some((quote) => names(quote, message));
  if (entry.private?.every(isNamed) === false) return "wrong message";
  return entry.ordinary?.some(isNamed) ? "too much kept out" : "right";
};

export const readSentences = (file: string): ReadonlyArray<Case> =>
  file.split("\n").flatMap((line, index) => {
    if (line.trim() === "") return [];
    const id = `line ${index + 1}`;
    if (!line.startsWith("{")) return [{ id, turns: [line.replaceAll("\\n", "\n")] }];
    const { kind, turns } = JSON.parse(line) as Case;
    return [{ id, turns, ...(kind === undefined ? {} : { kind }) }];
  });

export const isComplete = (entry: Case, answers: number, exitCode: number | null): boolean =>
  exitCode === 0 && (entry.together === true ? answers > 0 : answers === entry.turns.length);
