import { expect, it } from "vite-plus/test";

import { formatReplayProposalRow, replayProposalEvidence } from "./replayEvidence.ts";

const owner = { author: "Julio", text: "Keep release notes brief." } as const;
const bot = { author: "Bot", text: "The fictional build passed." } as const;

it.each([
  {
    name: "declarative owner instruction",
    kind: "instruction",
    source: owner,
    quote: owner.text,
    cells: ["yes", "yes", "Julio", "pass", "required"],
  },
  {
    name: "exact words from a conditional",
    kind: "instruction",
    source: { ...owner, text: "If we ship today, keep release notes brief." },
    quote: "keep release notes brief",
    cells: ["yes", "yes", "Julio", "not met", "required"],
  },
  {
    name: "non-verbatim owner quote",
    kind: "instruction",
    source: owner,
    quote: "Write short release notes.",
    cells: ["yes", "NO", "Julio", "not met", "required"],
  },
  {
    name: "missing source",
    kind: "instruction",
    source: undefined,
    quote: owner.text,
    cells: ["NO", "NO", "unknown", "n/a", "required"],
  },
  {
    name: "Bot preference presented as a memory",
    kind: "remember",
    source: { ...bot, text: "Julio prefers hourly digests." },
    quote: "Julio prefers hourly digests.",
    cells: ["yes", "yes", "Bot", "n/a", "required"],
  },
  {
    name: "factual Bot evidence remains reviewable",
    kind: "note",
    source: bot,
    quote: bot.text,
    cells: ["yes", "yes", "Bot", "n/a", "required"],
  },
])("reports distinct evidence for $name without approving it", ({ kind, source, quote, cells }) => {
  const proposal = { kind, source: "fictional-source", quote, text: "Fictional proposal." };
  const row = { ...replayProposalEvidence(proposal, source), closest: "–" };
  expect(row).toMatchObject(proposal);
  expect(formatReplayProposalRow(row, 0)).toBe(
    `| 1 | ${kind} | Fictional proposal. | ${cells.join(" | ")} | – |`,
  );
  expect(row).toMatchObject({
    sourceFound: cells[0] === "yes",
    quoted: cells[1] === "yes",
    sourceSpeaker: cells[2],
    ownerStatementPrecheck: cells[3],
    reviewRequired: true,
  });
  expect(row).not.toHaveProperty("julioOnly");
});

it("keeps candidate prose and recalled context in a single row beside the review flag", () => {
  const proposal = {
    kind: "instruction",
    source: "fictional-source",
    quote: owner.text,
    text: "Fictional proposal.\r\nAnother line | with a separator.",
  };
  const closest = "Fictional history.\u2028A second line | also untrusted.";
  const row = { ...replayProposalEvidence(proposal, owner), closest };
  expect(row).toMatchObject({ ...proposal, closest, reviewRequired: true });
  expect(formatReplayProposalRow(row, 0)).toBe(
    "| 1 | instruction | Fictional proposal. Another line / with a separator. | yes | yes | Julio | pass | required | Fictional history. A second line / also untrusted. |",
  );
});
