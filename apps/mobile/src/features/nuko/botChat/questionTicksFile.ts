import { nukoQuestionTicks } from "@t3tools/shared/nuko/chatCards";

import { writeFileAtomically } from "../../../lib/atomic-file";

/** Beside the drafts, so a typed answer restored after a restart keeps its card's ticks. */
export async function persistNukoQuestionTicks() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, "composer-drafts");
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, "nuko-question-ticks.json");
  if (file.exists) nukoQuestionTicks.hydrate(JSON.parse(await file.text()));
  nukoQuestionTicks.subscribe(() => {
    void writeFileAtomically(file, JSON.stringify(nukoQuestionTicks.snapshot())).catch(() => {});
  });
}
