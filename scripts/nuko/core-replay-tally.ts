// oxlint-disable effecttsgo/node-builtin-import -- Part of core-replay.ts, which somebody runs by hand.
import * as NodeCrypto from "node:crypto";

export type Fact = string | number | boolean;

export interface Judged {
  readonly name: string;
  readonly eventId: string;
  readonly expected: string;
  readonly recorded: string;
  readonly isEqual?: boolean;
  readonly facts?: Readonly<Record<string, Fact>>;
  readonly explain?: () => Readonly<Record<string, unknown>>;
  readonly judge?: string | undefined;
}

export interface Counter {
  readonly judged: (decision: Judged) => void;
  readonly skip: (why: string) => void;
}

export type Basis = "events" | "rows" | "kept";

export interface Difference {
  readonly event: string;
  readonly expected: string;
  readonly recorded: string;
  readonly decidedBy: Readonly<Record<string, Fact>>;
  readonly judge: string;
  readonly count: number;
  readonly messages?: number;
  readonly examples: ReadonlyArray<string>;
}

export interface FlowReport {
  readonly basis: Basis;
  readonly compared: number;
  readonly equal: number;
  readonly differences: ReadonlyArray<Difference>;
  readonly notComparable: Readonly<Record<string, number>>;
  readonly byEvent: Readonly<Record<string, { readonly compared: number; readonly equal: number }>>;
  readonly guessedWant: number;
}

export interface Explained {
  readonly reference: string;
  readonly event: string;
  readonly judge: string;
  readonly expected: string;
  readonly recorded: string;
  readonly facts: unknown;
}

export const referenceOf = (eventId: string) =>
  NodeCrypto.createHash("sha256").update(eventId).digest("hex").slice(0, 12);

const LOOK = "look: a bug in the core or in the server";
const EXAMPLES = 3;

export interface Explain {
  readonly references?: ReadonlyArray<string>;
  readonly ofEachKind?: number;
}
type Kind = Omit<Difference, "messages"> & {
  count: number;
  examples: Array<string>;
  readonly subjects: Set<string>;
};

export class Tally implements Counter {
  compared = 0;
  equal = 0;
  guessedWant = 0;
  readonly byEvent: Record<string, { compared: number; equal: number }> = {};
  readonly notComparable: Record<string, number> = {};
  readonly differences = new Map<string, Kind>();
  readonly explained: Array<Explained> = [];
  readonly #references: ReadonlySet<string>;
  readonly #ofEachKind: number;
  constructor({ references = [], ofEachKind = 0 }: Explain = {}) {
    this.#references = new Set(references);
    this.#ofEachKind = ofEachKind;
  }
  readonly skip = (why: string) => {
    this.notComparable[why] = (this.notComparable[why] ?? 0) + 1;
  };
  readonly judged = ({
    name,
    eventId,
    expected,
    recorded,
    isEqual = expected === recorded,
    facts = {},
    explain: more,
    judge = LOOK,
    decidedBy = () => facts,
    subject,
  }: Judged & {
    readonly decidedBy?: () => Readonly<Record<string, Fact>>;
    readonly subject?: string | undefined;
  }) => {
    const event = (this.byEvent[name] ??= { compared: 0, equal: 0 });
    this.compared += 1;
    event.compared += 1;
    const reference = referenceOf(eventId);
    const explain = () =>
      this.explained.push({
        reference,
        event: name,
        judge: isEqual ? "equal" : judge,
        expected,
        recorded,
        facts: { ...facts, ...more?.() },
      });
    const isAsked = this.#references.has(reference);
    if (isAsked) explain();
    if (isEqual) {
      this.equal += 1;
      event.equal += 1;
      return;
    }
    const by = decidedBy();
    const key = JSON.stringify([name, expected, recorded, by]);
    const kind = this.differences.get(key) ?? {
      event: name,
      expected,
      recorded,
      decidedBy: by,
      judge,
      count: 0,
      examples: [],
      subjects: new Set<string>(),
    };
    this.differences.set(key, kind);
    if (judge === LOOK && !isAsked && kind.count < this.#ofEachKind) explain();
    kind.count += 1;
    if (kind.examples.length < Math.max(EXAMPLES, this.#ofEachKind)) kind.examples.push(reference);
    if (subject !== undefined) kind.subjects.add(subject);
  };
  report(basis: Basis): FlowReport {
    return {
      basis,
      compared: this.compared,
      equal: this.equal,
      guessedWant: this.guessedWant,
      byEvent: this.byEvent,
      notComparable: this.notComparable,
      differences: [...this.differences.values()]
        .toSorted((left, right) => right.count - left.count)
        .map(({ subjects, ...kind }) => ({
          ...kind,
          ...(subjects.size === 0 ? {} : { messages: subjects.size }),
        })),
    };
  }
}
