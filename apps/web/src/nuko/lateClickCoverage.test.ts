// oxlint-disable effecttsgo/node-builtin-import -- reads real source files on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

const SOURCE = NodePath.resolve(import.meta.dirname, "..");
const ANSWERS =
  /^(threadHandoffEnvironment\.(adopt|start|cancel)$|(\w+\.)*(addToolSecret|answer|approve|confirmSideChatTurn|decide|decline|deny|dismiss|reject|replyToQuestion|resolve|respond|resumeWorkflowRun|retryAnswer|tryToolAgain))/;
const COMMAND = /use(?:Atom|Orchestration)Command\(\s*([\w.]+)/g;
const TOP_LEVEL = /^(?:export )?(?:default )?(?:async )?(?:function|const) (\w+)/gm;

const EXCEPTIONS: Readonly<Record<string, string>> = {
  "components/ConnectDeviceApprovalCoordinator.tsx ConnectDeviceRequestToasts":
    "new device sign-ins, which follow in their own change",
  "components/chat/ChildThreadApprovals.tsx OtherThreadApproval":
    "ComposerPendingApprovalActions marks its buttons",
  "components/chat/HandoffRequestCard.tsx PendingHandoffRequest":
    "secrets and access: not covered yet",
  "components/chat/LinkRequestCard.tsx LinkRequestDialog": "a dialog the owner opened",
  "components/chat/LinkRequestCard.tsx PendingLinkRequest": "secrets and access: not covered yet",
  "components/chat/SecretRequestCard.tsx PendingSecretRequestForm":
    "secrets and access: not covered yet",
  "components/chat/ThreadHandoffBanner.tsx useThreadHandoffBannerItem":
    "secrets and access: not covered yet",
  "components/chat/ThreadHandoffDialog.tsx ThreadHandoffDialog": "a dialog the owner opened",
  "components/chat/usePendingThreadRequests.ts usePendingThreadRequests":
    "the composer and the approval buttons are marked",
  "components/chat/useSideChat.ts useSideChat":
    "looks up a side chat already sent, answers nothing",
  "components/cloud/HostRequests.tsx useHostRequestDecision": "secrets and access: not covered yet",
  "components/onboarding/WelcomeAgentSetup.tsx StepBody": "a sign-in form the owner opened",
  "components/settings/ConnectDeviceApprovalSettings.tsx ConnectDeviceApprovalSettings":
    "new device sign-ins, which follow in their own change",
  "components/settings/ProjectWorktreeLayoutSettings.tsx CheckoutWorktreeLayout":
    "a setting the owner opened",
  "components/settings/ProviderAuthenticationSection.tsx ProviderAuthenticationSection":
    "a sign-in form the owner opened",
  "components/workflows/WorkflowInbox.tsx WorkflowInbox":
    "InboxPreview marks the choices; a number only selects one, Enter sends it",
  "components/workflows/WorkflowRunFeed.tsx WorkflowRunFeed": "WorkflowPauseCard marks Resume",
  "nuko/NukoBotToolsSection.tsx NukoBotToolFix":
    "a settings page: adds a typed secret, or checks a tool again",
  "nuko/botUi/NukoBotOpenWork.tsx DismissListed":
    "dismisses a line of finished or stalled work, nothing runs",
  "nuko/botUi/NukoQuestionCard.tsx useNukoAnswerByText":
    "the composer marks the question its text answers",
  "nuko/desk/DeskCard.tsx FailedAnswerActions": "DeskCard marks the card",
  "nuko/desk/DeskCard.tsx ProposalActions": "DeskCard marks the card",
  "nuko/desk/DeskCard.tsx QuestionActions": "DeskCard marks the card",
  "nuko/desk/DeskCard.tsx useDismissQuestion": "DeskCard marks the card",
  "nuko/rsi/NukoBotRsiTab.tsx useRsiActionsAndPermissions":
    "ApprovalRow and ImprovementDetailPopover mark their buttons",
  "nuko/standby/NukoBotStandby.tsx NukoBotStandby": "secrets and access: not covered yet",
  "nuko/standby/NukoStandbyEnrollments.tsx NukoStandbyEnrollments":
    "secrets and access: not covered yet",
  "nuko/useAnswerApproval.ts useAnswerApproval": "the cards that call it mark the request",
};

const answering = NodeFS.readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
  .flatMap((file) => {
    const text = NodeFS.readFileSync(NodePath.join(SOURCE, file), "utf8");
    const starts = [...text.matchAll(TOP_LEVEL)];
    return starts.map((start, index) => ({
      control: `${file.replaceAll("\\", "/")} ${start[1]!}`,
      text: text.slice(start.index, starts[index + 1]?.index),
    }));
  })
  .filter(({ text }) => [...text.matchAll(COMMAND)].some((match) => ANSWERS.test(match[1]!)));

it("marks every control that answers a request, so a late second click is stopped", () => {
  const open = answering
    .filter(({ control, text }) => !text.includes("data-nuko-request") && !EXCEPTIONS[control])
    .map(({ control }) => control);
  expect(open, "add data-nuko-request, or list the control in EXCEPTIONS with a reason").toEqual(
    [],
  );
});

it("keeps no exception that is no longer needed", () => {
  const needed = new Set(
    answering
      .filter(({ text }) => !text.includes("data-nuko-request"))
      .map(({ control }) => control),
  );
  expect(Object.keys(EXCEPTIONS).filter((control) => !needed.has(control))).toEqual([]);
});
