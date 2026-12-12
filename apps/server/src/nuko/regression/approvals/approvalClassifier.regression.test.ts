/**
 * Protected regression tests: a Bot can approve its worker's ordinary commits, source file reads
 * and env-prefixed commands again. An earlier trim deleted several of these inputs; they are back here.
 * See docs/nuko/regression-suite/approvals-behest-merge-gate.md.
 */
import { describe, expect, it } from "vite-plus/test";

import {
  type ApprovalAction,
  type ApprovalItem,
  type BotApprovalFacts,
  classifyBotApproval,
} from "../../approvalClassifier.ts";

const commandFacts = (input: string): BotApprovalFacts => ({
  request: { kind: "command" },
  item: {
    type: "approval_request",
    requestId: "req-1",
    requestKind: "command",
    prompt: input,
  } as unknown as ApprovalItem,
  action: { type: "command_execution", input } as unknown as ApprovalAction,
  workspace: "/Users/julio/code/app",
  home: "/Users/julio",
  secretsPaths: ["/Users/julio/.nuko/userdata/secrets"],
});

// Regression for #100: https://github.com/nuko-nova-dynamics/nuko/pull/100
describe.each([false, true])("#100 approvals in the workspace with Acts for me %s", (actsForMe) => {
  const scope = {
    actsForMe,
    home: "/Users/j",
    workspace: "/Users/j/Projects/wt",
    projectRoots: ["/Users/j/Projects/app", "/Users", "/"],
    privateRoots: ["/Users/j/.nuko/scratch/w1"],
  };

  it.each([
    "git commit -m 'Fix typo'",
    "git commit -m'Fix typo'",
    "git commit -am 'Fix typo'",
    "git commit --message 'Fix typo'",
    "git commit --message='Document .env, then review [fixtures]; see <notes>'",
    "git tag -m 'Release notes' v1",
    "git merge --message='Merge notes' branch",
    "git stash push -m 'Work in progress'",
    "git stash save -m 'Work in progress'",
    "git notes add -m 'Review notes' HEAD",
    "git revert --message='Revert notes' HEAD",
    "git revert -m '1' HEAD",
    "echo 'a b; c > d' > ./notes",
    "echo 'a [b]' | wc -c",
    "printf '%s\\\\n' 'a b' > ./notes",
    "cat src/auth.ts",
    "head -20 src/session.ts",
    "env CI=1 pnpm test",
    "CI=1 pnpm test",
    "env CI=1 FORCE_COLOR=1 pnpm test",
  ])("#100 a Bot can approve %s", (input) => {
    expect(classifyBotApproval({ ...commandFacts(input), ...scope }).kind).toBe("bot");
  });
});
