import {
  NUKO_DREAM_CHECKLIST,
  routineNeedsNowMarker,
  routineNeedsOwnerNow,
} from "@t3tools/contracts";
import { afterEach, assert, it } from "@effect/vitest";

import { JULIO_OWNER, renderOwnerText, swapNukoOwner } from "./owner.ts";
import { TEST_OWNER } from "./testOwner.ts";
import { nukoToolFreeRefused } from "./promises/toolFree.ts";
import { routineRunPrompt } from "./routines/routineTasks.ts";

// Runtime text outside the tool lists (the prompt surface golden covers those): each owner is
// named with their own pronouns, and a legacy install's saved defaults read as before.
let restore = () => {};
afterEach(() => restore());

it("names the owner in a closed mail thread's refusal", () => {
  restore = swapNukoOwner(TEST_OWNER);
  assert.strictEqual(
    nukoToolFreeRefused(),
    "This thread read Alex's mail, so it stays closed: it cannot be continued, sent to another model or machine, or forked. Ask the Bot in its own chat instead.",
  );
  restore();
  restore = swapNukoOwner({ name: "Sam", pronouns: "they" });
  assert.include(nukoToolFreeRefused(), "This thread read Sam's mail");
});

it("names the owner in the default dream checklist", () => {
  restore = swapNukoOwner({ name: "Alex", pronouns: "they" });
  const checklist = renderOwnerText(NUKO_DREAM_CHECKLIST);
  assert.include(checklist, "shown in Alex's own words");
  assert.include(checklist, "if Alex repeated the same request");
  assert.notInclude(checklist, JULIO_OWNER.name);
  assert.notInclude(checklist, "{{");
});

it("runs a built-in routine still on its default with the default for today's owner", () => {
  restore = swapNukoOwner({ name: "Alex", pronouns: "they" });
  // Saved for the legacy owner before the owner setting, or while no owner was set.
  assert.strictEqual(
    routineRunPrompt(`Write ${JULIO_OWNER.name}'s morning brief.`, "brief"),
    "Write Alex's morning brief.",
  );
  assert.strictEqual(
    routineRunPrompt("Write the user's morning brief.", "brief"),
    "Write Alex's morning brief.",
  );
  assert.strictEqual(
    routineRunPrompt("Compare this week's drafts with what the user sent.", "voice"),
    "Compare this week's drafts with what Alex sent.",
  );
  const ownerDream = renderOwnerText(NUKO_DREAM_CHECKLIST, JULIO_OWNER);
  assert.strictEqual(routineRunPrompt(ownerDream, "dream"), renderOwnerText(NUKO_DREAM_CHECKLIST));
  assert.strictEqual(
    routineRunPrompt(NUKO_DREAM_CHECKLIST, "dream"),
    renderOwnerText(NUKO_DREAM_CHECKLIST),
  );
  // An edited prompt, or one that is not a built-in routine's, runs as written.
  const edited = `Write ${JULIO_OWNER.name}'s morning brief, and keep it to three lines.`;
  assert.strictEqual(routineRunPrompt(edited, "brief"), edited);
  // Another word where the owner's name goes is an edit, not a default saved for that "owner".
  assert.strictEqual(
    routineRunPrompt("Write next Tuesday's morning brief.", "brief"),
    "Write next Tuesday's morning brief.",
  );
  assert.strictEqual(
    routineRunPrompt(`${ownerDream}\nAlso check notes.`, "dream"),
    `${ownerDream}\nAlso check notes.`,
  );
  assert.strictEqual(
    routineRunPrompt(`Write ${JULIO_OWNER.name}'s morning brief.`, null),
    `Write ${JULIO_OWNER.name}'s morning brief.`,
  );
  // The legacy owner's saved defaults run unchanged.
  restore();
  restore = swapNukoOwner(JULIO_OWNER);
  assert.strictEqual(
    routineRunPrompt(`Write ${JULIO_OWNER.name}'s morning brief.`, "brief"),
    `Write ${JULIO_OWNER.name}'s morning brief.`,
  );
  assert.strictEqual(routineRunPrompt(ownerDream, "dream"), ownerDream);
});

it("marks a heartbeat that needs the owner now with the owner's name", () => {
  assert.strictEqual(routineNeedsNowMarker("Julio"), "NEEDS JULIO NOW");
  assert.strictEqual(routineNeedsNowMarker("Mary Ann"), "NEEDS MARY ANN NOW");
  assert.strictEqual(routineNeedsNowMarker(""), "NEEDS OWNER NOW");
  assert.strictEqual(routineNeedsNowMarker("José"), "NEEDS OWNER NOW");
});

it("reads only the markers Nuko issues as needing the owner now", () => {
  for (const marker of ["NEEDS JULIO NOW", "NEEDS OWNER NOW", "NEEDS ALEX NOW"]) {
    assert.isTrue(routineNeedsOwnerNow(`${marker}\nThe deploy failed.`, "Alex"), marker);
  }
  assert.isFalse(routineNeedsOwnerNow("NEEDS REVIEW NOW\nPR #5 waits.", "Alex"));
  assert.isFalse(routineNeedsOwnerNow("NEEDS MARY NOW\nThe deploy failed.", "Alex"));
  assert.isFalse(routineNeedsOwnerNow("NEEDS ALEX NOW\nThe deploy failed.", null));
});
