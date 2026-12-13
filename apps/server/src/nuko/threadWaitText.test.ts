import { describe, expect, it } from "@effect/vitest";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";

describe("thread wait wording", () => {
  it("never tells an agent to call t3_thread_wait again after a timeout", () => {
    const wait = OrchestratorToolkit.tools.t3_thread_wait.description ?? "";
    expect(wait).not.toMatch(/call again/u);
    expect(wait).toMatch(/end your turn/u);
  });

  it("points t3_thread_launch at a completion wake instead of a wait", () => {
    const launch = ProjectToolkit.tools.t3_thread_launch.description ?? "";
    expect(launch).not.toContain("Follow it with `t3_thread_read` or `t3_thread_wait`.");
    expect(launch).toContain("pass `notifyOnCompletion` and end your turn");
  });
});
