// oxlint-disable effecttsgo/node-builtin-import -- Creates ephemeral temp dirs to test local Git memory repo.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  commitBotMemoryChange,
  diffBotMemory,
  initBotMemoryRepo,
  listBotMemoryCommits,
  rollbackBotMemoryCommit,
} from "./gitMemoryRepo.ts";

describe("gitMemoryRepo", () => {
  it.effect("initializes, commits changes, computes diffs, and rolls back safely", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "nuko-gitmem-")),
      );
      try {
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "preferences.md"), "Always use pnpm.\n", "utf8"),
        );
        const initialized = yield* initBotMemoryRepo(dir);
        expect(initialized).toBe(true);

        // No-op commit when nothing changed.
        const noop = yield* commitBotMemoryChange(dir, { message: "noop" });
        expect(noop.committed).toBe(false);

        // Apply a bad edit, commit it, inspect diff, and roll it back.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(dir, "preferences.md"),
            "Always use pnpm.\nBad hallucinated rule.\n",
            "utf8",
          ),
        );
        const badCommit = yield* commitBotMemoryChange(dir, {
          message: "dream: add rule",
          paths: ["preferences.md"],
        });
        expect(badCommit.committed).toBe(true);
        expect(badCommit.sha).toBeTruthy();
        expect(badCommit.changedFiles).toContain("preferences.md");

        const patch = yield* diffBotMemory(dir, "HEAD~1", "HEAD");
        expect(patch).toContain("+Bad hallucinated rule.");

        const reverted = yield* rollbackBotMemoryCommit(dir, badCommit.sha!);
        expect(reverted.reverted).toBe(true);

        const afterRollback = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "preferences.md"), "utf8"),
        );
        expect(afterRollback).toBe("Always use pnpm.\n");

        const commits = yield* listBotMemoryCommits(dir, 10);
        expect(commits.length).toBe(3);
        expect(commits[0]?.subject).toContain("Revert");
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }),
  );
});
