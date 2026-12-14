import { describe, expect, it } from "vite-plus/test";

import { nukoBotToolStatus } from "./botToolStatus.ts";

describe("nukoBotToolStatus", () => {
  it("maps Behest mail commands without leaking mail bodies or tokens", () => {
    expect(
      nukoBotToolStatus({
        toolName: "mcp__behest__postmaster",
        input: { args: ["behest", "threads", "list", "--unread"] },
      }),
    ).toEqual({
      phrase: "Checking mail",
      icon: "mail",
      rawTool: "mcp__behest__postmaster",
    });

    const draft = nukoBotToolStatus({
      toolName: "mcp__behest__postmaster",
      input: {
        args: [
          "behest",
          "draft",
          "create",
          "--text=Confidential email body with sk_live_1234567890",
        ],
        stdin: "Secret body content",
      },
    });
    expect(draft).toEqual({
      phrase: "Drafting a reply",
      icon: "mail",
      rawTool: "mcp__behest__postmaster",
    });
    expect(draft?.phrase).not.toContain("Confidential");
    expect(draft?.phrase).not.toContain("sk_live");

    expect(
      nukoBotToolStatus({
        toolName: "mcp__behest__postmaster",
        input: { command: "behest draft send d_123" },
      }),
    ).toEqual({
      phrase: "Sending mail",
      icon: "mail",
      rawTool: "mcp__behest__postmaster",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__behest__postmaster",
        input: { args: ["threads", "search", "invoice"] },
      }),
    ).toEqual({
      phrase: "Searching mail",
      icon: "mail",
      rawTool: "mcp__behest__postmaster",
    });
  });

  it("maps PR and CI tools with safe PR numbers from number or URL", () => {
    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__pull_request_read",
        input: { number: 512 },
      }),
    ).toEqual({
      phrase: "Reading PR #512",
      icon: "pr",
      rawTool: "mcp__t3-code__pull_request_read",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__nuko-mac__ci_logs",
        input: { url: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/488?token=secret" },
      }),
    ).toEqual({
      phrase: "Checking CI on PR #488",
      icon: "pr",
      rawTool: "mcp__nuko-mac__ci_logs",
    });

    expect(
      nukoBotToolStatus({
        toolName: "t3_bot_merge_check",
        input: { pullRequestUrl: "https://github.com/owner/repo/pull/91" },
      }),
    ).toEqual({
      phrase: "Checking PR #91",
      icon: "pr",
      rawTool: "t3_bot_merge_check",
    });

    expect(
      nukoBotToolStatus({
        toolName: "t3_bot_open_prs",
      }),
    ).toEqual({
      phrase: "Checking open PRs",
      icon: "pr",
      rawTool: "t3_bot_open_prs",
    });
  });

  it("maps Bot messaging with safe Bot names and rejects unsafe subjects", () => {
    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_message",
        input: { bot: "@Scout", message: "Private instructions" },
      }),
    ).toEqual({
      phrase: "Messaging Scout",
      icon: "message",
      rawTool: "mcp__t3-code__t3_bot_message",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_message",
        input: { bot: "sk_live_secret_token_value", message: "hi" },
      }),
    ).toEqual({
      phrase: "Messaging a Bot",
      icon: "message",
      rawTool: "mcp__t3-code__t3_bot_message",
    });

    expect(
      nukoBotToolStatus({
        toolName: "t3_bot_group_message",
        input: { group: "Life chat", message: "Update" },
      }),
    ).toEqual({
      phrase: "Posting in Life chat",
      icon: "message",
      rawTool: "t3_bot_group_message",
    });
  });

  it("maps browser tools with safe hostnames only and never leaks paths or query tokens", () => {
    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__preview_open",
        input: { url: "https://www.github.com/nuko-nova-dynamics/nukocodebot?token=ghp_abc123" },
      }),
    ).toEqual({
      phrase: "Opening github.com",
      icon: "browser",
      rawTool: "mcp__t3-code__preview_open",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__preview_open",
        input: { url: "http://127.0.0.1:5733/pair#token=SECRET" },
      }),
    ).toEqual({
      phrase: "Opening a page",
      icon: "browser",
      rawTool: "mcp__t3-code__preview_open",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__chrome-devtools__navigate_page",
        input: { url: "https://dashboard.stripe.com/payments/secret" },
      }),
    ).toEqual({
      phrase: "Checking dashboard.stripe.com",
      icon: "browser",
      rawTool: "mcp__chrome-devtools__navigate_page",
    });
  });

  it("maps desktop, computer use, memory, routines, delegation, files, and unwrapped MCP calls", () => {
    expect(
      nukoBotToolStatus({ toolName: "cua_repl.js", input: { code: "sky.click(1, 2)" } }),
    ).toEqual({
      phrase: "On its computer",
      icon: "computer",
      rawTool: "cua_repl.js",
    });

    expect(
      nukoBotToolStatus({ toolName: "mcp__t3-code__t3_bot_recall", input: { query: "shipping" } }),
    ).toEqual({
      phrase: "Searching memory",
      icon: "memory",
      rawTool: "mcp__t3-code__t3_bot_recall",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_routine_save",
        input: { title: "Morning" },
      }),
    ).toEqual({
      phrase: "Updating a routine",
      icon: "routine",
      rawTool: "mcp__t3-code__t3_bot_routine_save",
    });

    expect(
      nukoBotToolStatus({ toolName: "mcp__t3-code__delegate_task", input: { task: "secret" } }),
    ).toEqual({
      phrase: "Starting a worker",
      icon: "delegate",
      rawTool: "mcp__t3-code__delegate_task",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_file_write",
        input: { action: "create", path: "/etc/secret", text: "super secret file contents" },
      }),
    ).toEqual({
      phrase: "Drafting the file",
      icon: "file",
      rawTool: "mcp__t3-code__t3_bot_file_write",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_mcp_call",
        input: {
          server: "behest",
          tool: "postmaster",
          arguments: { args: ["threads", "list"] },
        },
      }),
    ).toEqual({
      phrase: "Checking mail",
      icon: "mail",
      rawTool: "mcp__t3-code__t3_bot_mcp_call",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_mcp_call",
        input: {
          server: "linear",
          tool: "list_issues",
        },
      }),
    ).toEqual({
      phrase: "Using Linear",
      icon: "tool",
      rawTool: "mcp__t3-code__t3_bot_mcp_call",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_mcp_call",
        input: {
          server: "cua-driver",
          tool: "click",
        },
      }),
    ).toEqual({
      phrase: "On its computer",
      icon: "computer",
      rawTool: "mcp__t3-code__t3_bot_mcp_call",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_mcp_call",
        input: {
          server: "sk_live_secret_server",
          tool: "ghp_secret_tool",
        },
      }),
    ).toEqual({
      phrase: "Using a tool",
      icon: "tool",
      rawTool: "mcp__t3-code__t3_bot_mcp_call",
    });

    expect(
      nukoBotToolStatus({
        toolName: "mcp__t3-code__t3_bot_mcp_call",
        input: {
          server: "glpat-secret-token-value",
          tool: "read",
        },
      }),
    ).toEqual({
      phrase: "Using a tool",
      icon: "tool",
      rawTool: "mcp__t3-code__t3_bot_mcp_call",
    });

    expect(
      nukoBotToolStatus({
        toolName: "t3-code-thread_123_t3_bot_mcp_call",
        input: {
          server: "behest",
          tool: "postmaster",
          arguments: { args: ["threads", "list"] },
        },
      }),
    ).toEqual({
      phrase: "Checking mail",
      icon: "mail",
      rawTool: "t3-code-thread_123_t3_bot_mcp_call",
    });

    expect(
      nukoBotToolStatus({
        toolName: "t3-code-thread_123_pull_request_read",
        input: { number: 77 },
      }),
    ).toEqual({
      phrase: "Reading PR #77",
      icon: "pr",
      rawTool: "t3-code-thread_123_pull_request_read",
    });

    expect(nukoBotToolStatus({ toolName: "mcp__t3-code__t3_bot_ask" })).toEqual({
      phrase: "Waiting for you",
      icon: "waiting",
      rawTool: "mcp__t3-code__t3_bot_ask",
    });
  });

  it("maps standard turn item types and returns null for unrecognized plain titles", () => {
    expect(nukoBotToolStatus({ itemType: "command_execution" })).toEqual({
      phrase: "On its computer",
      icon: "computer",
      rawTool: "command_execution",
    });
    expect(nukoBotToolStatus({ itemType: "file_change" })).toEqual({
      phrase: "Editing a file",
      icon: "file",
      rawTool: "file_change",
    });
    expect(nukoBotToolStatus({ itemType: "web_search" })).toEqual({
      phrase: "Searching the web",
      icon: "browser",
      rawTool: "web_search",
    });
    expect(nukoBotToolStatus({ toolTitle: "Read file" })).toBeNull();
  });
});
