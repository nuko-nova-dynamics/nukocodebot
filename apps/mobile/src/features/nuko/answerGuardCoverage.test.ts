import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

const SOURCE = NodePath.resolve(import.meta.dirname, "../..");
const ANSWERS =
  /^(threadHandoffEnvironment\.(adopt|start|cancel)$|(\w+\.)*(addToolSecret|answer|approve|confirmSideChatTurn|decide|decline|deny|dismiss|reject|replyToQuestion|resolve|respond|resumeWorkflowRun|retryAnswer|tryToolAgain))/;
const COMMAND = /useAtomCommand\(\s*([\w.]+)/g;
const GUARD = /\b(useAnswerGuard|AnswerGuard|noteReply)\b/;

const EXCEPTIONS: Readonly<Record<string, string>> = {
  "features/connection/ConnectDeviceApprovalCoordinator.tsx":
    "a system alert, whose buttons the guard cannot reach",
  "features/nuko/NukoBotOpenWorkSection.tsx":
    "dismisses a line of finished or stalled work, nothing runs",
  "features/nuko/NukoBotToolsSection.tsx":
    "a settings page: adds a typed secret, or checks a tool again",
  "features/nuko/home/NukoDecision.tsx": "PendingApprovalCard holds the guard",
  "features/projects/AddProjectScreen.tsx": "a move the owner started",
  "features/settings/SettingsProviderAccountsRouteScreen.tsx": "a sign-in form the owner opened",
  "features/threads/ChildThreadApprovals.tsx": "PendingApprovalCard holds the guard",
  "features/threads/ThreadHandoffSheet.tsx": "a sheet the owner opened",
  "features/threads/useStartSideChat.ts": "looks up a side chat already sent, answers nothing",
  "state/use-selected-thread-requests.ts": "its cards hold the guard",
};

const answering = NodeFS.readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
  .map((file) => ({
    file: file.replaceAll("\\", "/"),
    text: NodeFS.readFileSync(NodePath.join(SOURCE, file), "utf8"),
  }))
  .filter(({ text }) => [...text.matchAll(COMMAND)].some((match) => ANSWERS.test(match[1]!)));

it("guards every control that answers a request against a late second tap", () => {
  const open = answering
    .filter(({ file, text }) => !GUARD.test(text) && EXCEPTIONS[file] === undefined)
    .map(({ file }) => file);
  expect(open, "use useAnswerGuard, or add the file to EXCEPTIONS with a reason").toEqual([]);
});

it("keeps no exception that is no longer needed", () => {
  const files = new Set(answering.map(({ file }) => file));
  expect(Object.keys(EXCEPTIONS).filter((file) => !files.has(file))).toEqual([]);
});
