import { describe, expect, it } from "vite-plus/test";

import { acpUnnamedTextEndsInsideCode, acpUserMcpServers } from "./adapter.ts";

describe("acpUnnamedTextEndsInsideCode", () => {
  it("detects text ending inside an unclosed inline code span or code fence", () => {
    expect(
      acpUnnamedTextEndsInsideCode("Permissions (config `umask 027` app `0750` & keyring `0"),
    ).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Use ``git status`` and ``npm test")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Look at `foo.")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho 'done.'\n")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("~~~\nls\n")).toBe(true);
  });

  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("acpUserMcpServers", () => {
  it("runs an HTTP server through T3's stdio relay, its secret header only in the environment", () => {
    const [entry] = acpUserMcpServers(
      [
        {
          name: "linear" as never,
          transport: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
          },
        },
      ],
      (_server, command) => command,
      { command: "/usr/bin/node", entrypoint: "/opt/t3/bin.js" },
    );
    expect(entry).toMatchObject({
      name: "linear",
      command: "/usr/bin/node",
      args: ["/opt/t3/bin.js", "acp-mcp-bridge"],
    });
    const stdio = entry as {
      readonly args: ReadonlyArray<string>;
      readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    };
    expect(JSON.stringify(stdio.args)).not.toContain("lin-secret");
    const env: Record<string, string> = Object.fromEntries(
      stdio.env.map(({ name, value }) => [name, value]),
    );
    expect(env.T3_ACP_MCP_RELAY_URL).toBe("https://mcp.linear.app/mcp");
    expect(JSON.parse(env.T3_ACP_MCP_RELAY_HEADERS!)).toEqual({
      Authorization: "Bearer lin-secret",
    });
  });
});
