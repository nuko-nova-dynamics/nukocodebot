import type { T3McpToolDefinition } from "../t3McpToolPresentation.ts";

/** Nuko's tools that clients label like upstream's t3_bot_ tools. */
export const NUKO_T3_MCP_TOOLS: Readonly<Record<string, T3McpToolDefinition>> = {
  t3_bot_instructions: {
    displayName: "Change its instructions",
    labels: ["Change", "Changing", "Changed", "its instructions"],
    icon: "t3-code",
    summaryAction: "bot-preference-save",
  },
  t3_bot_message: {
    displayName: "Message a Bot",
    labels: ["Message", "Messaging", "Messaged", "a Bot"],
    icon: "t3-code",
    summaryAction: "thread-send",
  },
  t3_bot_group_message: {
    displayName: "Post to a Bot group chat",
    labels: ["Post", "Posting", "Posted", "to a Bot group chat"],
    icon: "t3-code",
    summaryAction: "thread-send",
  },
  t3_thread_move: {
    displayName: "Move threads to another project",
    labels: ["Move", "Moving", "Moved", "threads to another project"],
    icon: "t3-code",
    summaryAction: "thread-update",
  },
  t3_bot_approval: {
    displayName: "Answer a worker's approval",
    labels: ["Check", "Checking", "Checked", "its workers' approvals"],
    icon: "t3-code",
    summaryAction: "thread-update",
  },
  t3_bot_list: {
    displayName: "List Bots",
    labels: ["List", "Listing", "Listed", "Bots"],
    icon: "t3-code",
    summaryAction: "thread-list",
  },
};

/** Nuko tools whose `sentMessage` the user sees as the agent's own words, like send_to_user. */
export const NUKO_SENDS_TO_USER: ReadonlySet<string> = new Set(["t3_bot_instructions"]);
