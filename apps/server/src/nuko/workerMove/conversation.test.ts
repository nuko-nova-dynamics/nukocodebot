import { expect, it } from "@effect/vitest";
import { moveConversation } from "./conversation.ts";

it("masks a private key before the conversation crosses the link", () => {
  const key = "-----BEGIN PRIVATE KEY-----\nfixture-only-value\n-----END PRIVATE KEY-----";
  const result = moveConversation([
    ["User", key],
    ["Assistant", "I saved the edit."],
  ]);
  expect(result.masked).toBe(true);
  expect(result.conversation).not.toContain("fixture-only-value");
  expect(result.conversation).toContain("I saved the edit.");
});

it("keeps the assignment and recent messages within the escaped JSON budget", () => {
  const result = moveConversation(
    [
      ["User", "older"],
      ["User", "\n".repeat(120)],
      ["Assistant", "newest"],
    ],
    60,
  );
  expect(result.conversation).toBe('[["User","older"],["Assistant","newest"]]');
  expect(result.omitted).toBe(1);
});

it("keeps the start of a long assignment and the tail of the latest update", () => {
  const result = moveConversation(
    [
      ["User", "assignment" + "x".repeat(120)],
      ["Assistant", "x".repeat(120) + "latest"],
    ],
    60,
  );
  expect(result.shortened).toBe(true);
  expect(result.conversation).toContain("assignment");
  expect(result.conversation).toContain("latest");
  expect(result.conversation.length).toBeLessThanOrEqual(60);
  expect(result.omitted).toBe(0);
});
