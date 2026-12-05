import { expect, it } from "@effect/vitest";
import { nukoUpdateProgressText, type ServerUpdateState } from "./server.ts";

it("distinguishes an unconfirmed Nuko update and its historical step from generic progress", () => {
  const normal = {
    status: "running",
    stage: "installing",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
  } satisfies ServerUpdateState;
  expect(nukoUpdateProgressText(normal)).toBeUndefined();
  expect(nukoUpdateProgressText({ ...normal, updateId: "update-1" })).toBeUndefined();

  const nuko = { ...normal, updateId: "nuko-00000000-0000-4000-8000-000000000001" };
  expect(nukoUpdateProgressText(nuko)).toBe("Update requested. Progress not confirmed.");
  expect(
    nukoUpdateProgressText({ ...nuko, nukoStep: "Waiting for another maintenance job to finish" }),
  ).toBe("Last reported step: Waiting for another maintenance job to finish");
});
