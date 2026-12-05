import { statedInOwnerMessage } from "../../src/nuko/memory/dreamFactCheck.ts";

interface ReplayProposal {
  readonly kind: string;
  readonly text: string;
  readonly source: string;
  readonly quote: string;
}

interface ReplaySource {
  readonly author: "Julio" | "Bot";
  readonly text: string;
}

export function replayProposalEvidence<P extends ReplayProposal>(
  proposal: P,
  source: ReplaySource | undefined,
) {
  const quoted =
    source !== undefined && proposal.quote.trim() !== "" && source.text.includes(proposal.quote);
  // Wording only: recorded authorship and a verbatim fragment cannot establish entailment
  // or distinguish a fact from a preference. The proposal's own kind never grants credit.
  const ownerStatementPrecheck =
    source?.author !== "Julio"
      ? "n/a"
      : quoted && statedInOwnerMessage(source.text, proposal.quote)
        ? "pass"
        : "not met";
  return {
    ...proposal,
    sourceFound: source !== undefined,
    quoted,
    sourceSpeaker: source?.author ?? "unknown",
    ownerStatementPrecheck,
    reviewRequired: true as const,
  };
}

export const replayEvidenceHeadings = [
  "source found",
  "quote is verbatim",
  "recorded speaker",
  "owner wording precheck",
  "human review",
] as const;

const reportCell = (text: string) =>
  text.replace(/\|/gu, "/").replace(/[\r\n\u2028\u2029]+/gu, " ");

export function formatReplayProposalRow(
  row: ReturnType<typeof replayProposalEvidence> & { readonly closest: string },
  index: number,
): string {
  return `| ${index + 1} | ${row.kind} | ${reportCell(row.text).slice(0, 220)} | ${row.sourceFound ? "yes" : "NO"} | ${row.quoted ? "yes" : "NO"} | ${row.sourceSpeaker} | ${row.ownerStatementPrecheck} | required | ${reportCell(row.closest)} |`;
}
