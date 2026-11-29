import { OrchestratorMcpFailure } from "@t3tools/contracts";

export const linkedAttachmentError = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Linked launches cannot carry attachments. Launch without the attachment and describe it in the message.",
  });
