// oxlint-disable effecttsgo/node-builtin-import -- reads real source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

const SOURCE = NodePath.resolve(import.meta.dirname, "..");
const ANSWERS =
  /^(threadHandoffEnvironment\.(adopt|start|cancel)$|(\w+\.)*(addToolSecret|answer|approve|confirmSideChatTurn|decide|decline|deny|dismiss|reject|replyToQuestion|resolve|respond|resumeWorkflowRun|retryAnswer|tryToolAgain))/;
const COMMAND = /use(?:Atom|Orchestration)Command\(\s*([\w.]+)/g;

const EXCEPTIONS: Readonly<Record<string, string>> = {
  "components/ConnectDeviceApprovalCoordinator.tsx": "names each device in its own alert",
  "components/chat/ChildThreadApprovals.tsx": "ComposerPendingApprovalActions marks the request",
  "components/chat/ThreadHandoffDialog.tsx": "a dialog the owner opened",
  "components/chat/HandoffRequestCard.tsx": "secrets and access: not covered yet",
  "components/chat/LinkRequestCard.tsx": "secrets and access: not covered yet",
  "components/chat/SecretRequestCard.tsx": "secrets and access: not covered yet",
  "components/chat/ThreadHandoffBanner.tsx": "secrets and access: not covered yet",
  "components/chat/usePendingThreadRequests.ts": "the composer marks the request",
  "components/cloud/HostRequests.tsx": "secrets and access: not covered yet",
  "components/onboarding/WelcomeAgentSetup.tsx": "a sign-in form the owner opened",
  "components/settings/ConnectDeviceApprovalSettings.tsx": "a settings list the owner opened",
  "components/settings/ProjectWorktreeLayoutSettings.tsx": "a setting the owner opened",
  "components/settings/ProviderAuthenticationSection.tsx": "a sign-in form the owner opened",
  "components/chat/useSideChat.ts": "looks up a side chat already sent, answers nothing",
  "nuko/NukoBotToolsSection.tsx": "a settings page: adds a typed secret, or checks a tool again",
  "nuko/botUi/NukoBotOpenWork.tsx": "dismisses a line of finished or stalled work, nothing runs",
  "nuko/desk/DeskQuestion.tsx": "DeskCard marks the request",
  "nuko/standby/NukoBotStandby.tsx": "secrets and access: not covered yet",
  "nuko/standby/NukoStandbyEnrollments.tsx": "secrets and access: not covered yet",
  "nuko/useAnswerApproval.ts": "the cards that call it mark the request",
};

const answering = NodeFS.readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
  .map((file) => ({
    file: file.replaceAll("\\", "/"),
    text: NodeFS.readFileSync(NodePath.join(SOURCE, file), "utf8"),
  }))
  .filter(({ text }) => [...text.matchAll(COMMAND)].some((match) => ANSWERS.test(match[1]!)));

it("marks every control that answers a request, so a late second click is stopped", () => {
  const open = answering
    .filter(({ file, text }) => !text.includes("data-nuko-request") && !EXCEPTIONS[file])
    .map(({ file }) => file);
  expect(open, "add data-nuko-request, or list the file in EXCEPTIONS with a reason").toEqual([]);
});

it("keeps no exception that is no longer needed", () => {
  const files = new Set(answering.map(({ file }) => file));
  expect(Object.keys(EXCEPTIONS).filter((file) => !files.has(file))).toEqual([]);
});
