import { expect, it } from "@effect/vitest";
import { EnvironmentId, Routine } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { copyRoutine } from "./copyRoutine.ts";

const decodeRoutine = Schema.decodeUnknownSync(Routine);

it("copies an approved webhook and its pending change without either webhook credential", () => {
  const stamp = "2026-01-02T00:00:00Z";
  const signature = { header: "x-signature", encoding: "hex", prefix: "sha256=" };
  const modelSelection = { instanceId: "replay", model: "fixture" };
  const task = {
    id: "task",
    title: "Handle releases",
    prompt: "Inspect release status",
    enabled: true,
    schedule: { type: "webhook", signature },
    projectId: "project",
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: stamp,
    updatedAt: stamp,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
    webhook: {
      path: "/webhook/url-credential",
      url: "https://home.invalid/webhook/url-credential",
      hasSecret: true,
    },
  };
  const routine = decodeRoutine({
    task,
    botThreadId: "bot",
    lastResult: null,
    fastApproved: true,
    pausedWithBot: false,
    disabledReason: null,
    lastSkip: null,
    activeRunThreadId: null,
    pendingChange: {
      title: "Revised releases",
      prompt: "Inspect releases",
      schedule: { type: "webhook", signature: { ...signature, secret: "signing-credential" } },
      projectId: null,
      enabled: true,
      requestedAt: stamp,
    },
  });
  const copy = copyRoutine(routine, EnvironmentId.make("home"), "America/New_York", []);
  expect(copy.schedule).toEqual({ type: "webhook" });
  expect(copy.pendingChange?.schedule).toEqual({ type: "webhook" });
  expect(copy.fastApproved).toBe(true);
  expect(JSON.stringify(copy)).not.toContain("credential");
});
