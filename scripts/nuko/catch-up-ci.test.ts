// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral git fixtures for the CI catch-up checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { checkAcceptance, checkCandidate, pickModel } from "./catch-up-ci.ts";
import { handResolvedAt } from "./resolution-review.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

function fixture() {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-catch-up-ci-"));
  const write = (file: string, text: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), text);
  };
  const commit = (message: string) => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  git(cwd, "init", "-q", "-b", "main");
  write("shared.ts", "export const a = 1;\n");
  write("pnpm-lock.yaml", "lock: 1\n");
  commit("root");
  git(cwd, "checkout", "-q", "-b", "upstream");
  write("upstream.ts", "export const u = 1; // T3 Code\n");
  const upstream = commit("upstream");
  git(cwd, "checkout", "-q", "main");
  write("resolved.ts", 'export const r = "T3 Code";\n');
  const base = commit("nuko");
  git(cwd, "merge", "-q", "--no-ff", "--no-edit", upstream);
  const merge = git(cwd, "rev-parse", "HEAD");
  const tree = (commit: string) => git(cwd, "rev-parse", `${commit}^{tree}`);
  return { cwd, write, commit, base, upstream, merge, tree };
}

it("accepts the trusted merge and one regeneration commit on top of it", () => {
  const { cwd, write, commit, base, upstream, merge, tree } = fixture();
  checkCandidate({ cwd, base, upstream, merge, verified: merge, macTree: tree(merge) });
  write("pnpm-lock.yaml", "lock: 2\n");
  write("upstream.ts", "export const u = 1; // Nuko\n");
  const verified = commit("Regenerate and resolve the Nuko catch-up");
  checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified) });
  expect(() =>
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(merge) }),
  ).toThrow(/macOS verified tree/);
});

it("refuses a regeneration commit that changes code", () => {
  const { cwd, write, commit, base, upstream, merge, tree } = fixture();
  write("upstream.ts", "export const u = 2;\n");
  const verified = commit("Regenerate and resolve the Nuko catch-up");
  expect(() =>
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified) }),
  ).toThrow(/changed upstream.ts beyond/);
});

it("refuses a verified merge whose tree is not the trusted merge's", () => {
  const { cwd, write, base, upstream, merge, tree } = fixture();
  write("backdoor.ts", "export {};\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--amend", "--no-edit");
  const verified = git(cwd, "rev-parse", "HEAD");
  expect(() =>
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified) }),
  ).toThrow(/is not the merge/);
});

it("refuses a regeneration that changes a path Codex reviewed", () => {
  const { cwd, write, commit, base, upstream, merge, tree } = fixture();
  const fingerprint = (at: string) =>
    handResolvedAt({ cwd, handResolved: [{ path: "resolved.ts", against: [] }] }, at)!.fingerprint;
  const hand = { paths: ["resolved.ts"], fingerprint: fingerprint(merge) };
  const review = {
    commit: merge,
    fingerprint: hand.fingerprint,
    verdict: "APPROVE" as const,
    round: 1,
    blockers: 0,
    shoulds: 0,
    provider: "catch-up-proxy",
    model: "m",
    effort: "high",
    at: "2026-12-14T00:00:00.000Z",
  };
  const resolution = { commit: merge, hand, review, models: { agent: "a", review: "m" } };
  checkCandidate({ cwd, base, upstream, merge, verified: merge, macTree: tree(merge), resolution });
  write("resolved.ts", 'export const r = "Nuko";\n');
  const verified = commit("Regenerate and resolve the Nuko catch-up");
  expect(() =>
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified), resolution }),
  ).toThrow(/no Codex review covers/);
});

it("checks the acceptance record's format, parents and tree", () => {
  const { cwd, merge, upstream, tree } = fixture();
  const previous = git(cwd, "commit-tree", tree(merge), "-m", "{}");
  const record = (body: unknown, ...parents: string[]) =>
    git(
      cwd,
      "commit-tree",
      tree(merge),
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      JSON.stringify(body),
    );
  const good = { commit: merge, upstream: { main: upstream, bots: upstream } };
  checkAcceptance(cwd, record(good, merge, previous), merge, upstream, previous);
  expect(() =>
    checkAcceptance(
      cwd,
      record({ ...good, upstream: { main: upstream } }, merge, previous),
      merge,
      upstream,
      previous,
    ),
  ).toThrow(/acceptance record is/);
  expect(() => checkAcceptance(cwd, record(good, merge), merge, upstream, previous)).toThrow(
    /parents/,
  );
});

it("picks the newest model of a family unless one is named", () => {
  const ids = [
    "claude-opus-4-1-20250805",
    "claude-opus-5-5",
    "claude-opus-latest",
    "gpt-6-sol",
    "gpt-6.2-sol",
  ];
  expect(pickModel(ids, /^claude-opus-\d/)).toBe("claude-opus-5-5");
  expect(pickModel(ids, /^gpt-\d[\d.]*-sol$/)).toBe("gpt-6.2-sol");
  expect(pickModel(ids, /^gpt-\d[\d.]*-sol$/, "gpt-6-sol")).toBe("gpt-6-sol");
  expect(() => pickModel(ids, /^claude-opus-\d/, "claude-opus-9")).toThrow(/does not list/);
});
