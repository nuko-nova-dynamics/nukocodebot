// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral git fixtures for the CI catch-up checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { rebrandSource } from "../lib/nuko/rebrand.ts";
import { nightAlreadyAccepted } from "./acceptance.ts";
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
  write("apps/web/src/upstream.ts", 'export const title = "T3 Code";\n');
  const upstream = commit("upstream");
  git(cwd, "checkout", "-q", "main");
  write("apps/web/src/resolved.ts", 'export const title = "T3 Code";\n');
  const base = commit("nuko");
  git(cwd, "merge", "-q", "--no-ff", "--no-edit", upstream);
  const merge = git(cwd, "rev-parse", "HEAD");
  const tree = (commit: string) => git(cwd, "rev-parse", `${commit}^{tree}`);
  const rebranded = (file: string) => {
    const before = NodeFS.readFileSync(NodePath.join(cwd, file), "utf8");
    const after = rebrandSource(file, before);
    expect(after).not.toBe(before);
    return after;
  };
  return { cwd, write, commit, base, upstream, merge, tree, rebranded };
}

it("accepts the trusted merge and one regeneration commit on top of it", async () => {
  const { cwd, write, commit, base, upstream, merge, tree, rebranded } = fixture();
  await checkCandidate({ cwd, base, upstream, merge, verified: merge, macTree: tree(merge) });
  write("pnpm-lock.yaml", "lock: 2\n");
  write("apps/web/src/upstream.ts", rebranded("apps/web/src/upstream.ts"));
  const verified = commit("Regenerate and resolve the Nuko catch-up");
  await checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified) });
  await expect(
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(merge) }),
  ).rejects.toThrow(/macOS verified tree/);
});

it("refuses a regeneration commit that changes more than the rebrand does", async () => {
  const { cwd, write, commit, base, upstream, merge, tree, rebranded } = fixture();
  write("apps/web/src/upstream.ts", `${rebranded("apps/web/src/upstream.ts")}\n`);
  const verified = commit("Regenerate and resolve the Nuko catch-up");
  await expect(
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified) }),
  ).rejects.toThrow(/changed apps\/web\/src\/upstream.ts beyond/);
});

it("refuses a verified merge whose tree is not the trusted merge's", async () => {
  const { cwd, write, base, upstream, merge, tree } = fixture();
  write("backdoor.ts", "export {};\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--amend", "--no-edit");
  const verified = git(cwd, "rev-parse", "HEAD");
  await expect(
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified) }),
  ).rejects.toThrow(/is not the merge/);
});

it("refuses a regeneration that changes a path Codex reviewed", async () => {
  const { cwd, write, commit, base, upstream, merge, tree, rebranded } = fixture();
  const fingerprint = (at: string) =>
    handResolvedAt({ cwd, handResolved: [{ path: "apps/web/src/resolved.ts", against: [] }] }, at)!
      .fingerprint;
  const hand = { paths: ["apps/web/src/resolved.ts"], fingerprint: fingerprint(merge) };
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
  await checkCandidate({
    cwd,
    base,
    upstream,
    merge,
    verified: merge,
    macTree: tree(merge),
    resolution,
  });
  write("apps/web/src/resolved.ts", rebranded("apps/web/src/resolved.ts"));
  const verified = commit("Regenerate and resolve the Nuko catch-up");
  await expect(
    checkCandidate({ cwd, base, upstream, merge, verified, macTree: tree(verified), resolution }),
  ).rejects.toThrow(/no Codex review covers/);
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
  const good = {
    commit: merge,
    upstream: { main: upstream, bots: upstream },
    night: "2026-12-15",
  };
  checkAcceptance(cwd, record(good, merge, previous), merge, upstream, previous, good.night);
  expect(() =>
    checkAcceptance(
      cwd,
      record({ ...good, upstream: { main: upstream } }, merge, previous),
      merge,
      upstream,
      previous,
      good.night,
    ),
  ).toThrow(/acceptance record is/);
  expect(() =>
    checkAcceptance(
      cwd,
      record({ ...good, night: "2026-12-16" }, merge, previous),
      merge,
      upstream,
      previous,
      good.night,
    ),
  ).toThrow(/acceptance record is/);
  expect(() =>
    checkAcceptance(cwd, record(good, merge), merge, upstream, previous, good.night),
  ).toThrow(/parents/);
});

it("skips a scheduled backstop whose night was already accepted, even with newer upstream", () => {
  const record = {
    commit: "a".repeat(40),
    upstream: { main: "b".repeat(40) },
    night: "2026-12-16",
  };
  expect(nightAlreadyAccepted({ event: "schedule", night: "2026-12-16", record })).toBe(true);
  expect(
    nightAlreadyAccepted({
      event: "schedule",
      night: "2026-12-16",
      record: { ...record, upstream: { main: "c".repeat(40) } },
    }),
  ).toBe(true);
});

it("does not skip the backstop when the local run failed or never ran that night", () => {
  expect(
    nightAlreadyAccepted({
      event: "schedule",
      night: "2026-12-16",
      record: { night: "2026-12-15" },
    }),
  ).toBe(false);
  expect(nightAlreadyAccepted({ event: "schedule", night: "2026-12-16", record: undefined })).toBe(
    false,
  );
});

it("does not skip a manual workflow_dispatch run", () => {
  expect(
    nightAlreadyAccepted({
      event: "workflow_dispatch",
      night: "2026-12-16",
      record: { night: "2026-12-16" },
    }),
  ).toBe(false);
});

it("picks the newest model of a family unless one is named", () => {
  const ids = [
    "claude-opus-4-1-20250805",
    "claude-opus-5-5",
    "claude-opus-latest",
    "gpt-6.2-astra",
    "gpt-6.3-astra",
    "gpt-6.2-sol",
  ];
  expect(pickModel(ids, /^claude-opus-\d/)).toBe("claude-opus-5-5");
  expect(pickModel(ids, /^gpt-\d[\d.]*-astra$/)).toBe("gpt-6.3-astra");
  expect(pickModel(ids, /^gpt-\d[\d.]*-astra$/, "gpt-6.2-astra")).toBe("gpt-6.2-astra");
  expect(() => pickModel(ids, /^claude-opus-\d/, "claude-opus-9")).toThrow(/does not list/);
  expect(() => pickModel(["claude-opus-5-5", "gpt-6.2-sol"], /^gpt-\d[\d.]*-astra$/)).toThrow(
    /only claude-opus-5-5, gpt-6\.2-sol/,
  );
});

it("runs the Actions catch-up as a backstop after the local timer's night", () => {
  const root = NodePath.join(import.meta.dirname, "../..");
  const workflow = NodeFS.readFileSync(
    NodePath.join(root, ".github/workflows/nuko-catch-up.yml"),
    "utf8",
  );
  const schedule = /- cron: "(\d+) (\d+) \* \* \*"\n\s+timezone: "America\/New_York"/.exec(
    workflow,
  );
  expect(schedule).not.toBeNull();
  expect(Number(schedule![2]) * 60 + Number(schedule![1])).toBeGreaterThanOrEqual(8 * 60);
});

it("schedules the local catch-up timer from 1 AM to 7 AM every night", () => {
  const timer = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "systemd", "nuko-catch-up.timer"),
    "utf8",
  );
  expect(timer).toMatch(/^OnCalendar=\*-\*-\* 01\.\.06:00,30:00$/m);
  expect(timer).toMatch(/^OnCalendar=\*-\*-\* 07:00:00$/m);
  expect(timer).toMatch(/^Persistent=true$/m);
  const plist = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "launchd", "com.nukonova.nuko.catch-up.plist"),
    "utf8",
  );
  for (const hour of [1, 2, 3, 4, 5, 6, 7])
    expect(plist).toContain(
      `<key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>0</integer>`,
    );
  expect(plist).toContain(
    "<key>Hour</key><integer>6</integer><key>Minute</key><integer>30</integer>",
  );
});
