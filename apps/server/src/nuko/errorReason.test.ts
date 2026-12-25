import { expect, it } from "@effect/vitest";

import { nukoErrorReason } from "./errorReason.ts";

const refused = (cause: unknown) => ({
  _tag: "OrchestratorDispatchError",
  message: "Failed to dispatch",
  cause,
});

it("names every error down to the first cause and gives its short message", () => {
  const cause = { _tag: "SqlError", reason: new Error("database is locked\nat line 3") };
  expect(nukoErrorReason(refused(cause))).toBe(
    "OrchestratorDispatchError < SqlError < Error: database is locked",
  );
  expect(nukoErrorReason({ _tag: "SendFailed", cause: "The folder is missing." })).toBe(
    "SendFailed: The folder is missing.",
  );
});

it("leaves the message out when it can quote what was read", () => {
  const cause = { _tag: "SchemaError", message: 'Expected number, got "my private words"' };
  expect(nukoErrorReason(refused(cause))).toBe("OrchestratorDispatchError < SchemaError");
  expect(nukoErrorReason({ _tag: "SendFailed", cause: 'Expected a date, actual "secret"' })).toBe(
    "SendFailed",
  );
});
