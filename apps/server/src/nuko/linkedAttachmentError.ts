import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";

export const linkedAttachmentError = (toolName: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      toolName === "t3_thread_launch"
        ? "This request did not start a linked thread. Pending uploads stay on this machine. If the file is already on the destination and the worker is allowed to read it, remove the attachment and reference its path in the launch message."
        : "This request was not sent to the linked environment. Linked requests cannot carry attachments.",
  });
