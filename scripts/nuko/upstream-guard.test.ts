import { describe, expect, it } from "vite-plus/test";

import { type ChangedFile, findViolations, patchesByHeader, patchOf } from "./upstream-guard.ts";

const UPSTREAM_FILE = "apps/server/src/environmentTheme.ts";
const upstream = new Set([
  UPSTREAM_FILE,
  "evals/mcp-tool-use/cases/orchestration.ndjson",
  "evals/thread-titles/cases.ts",
]);
const patch = (...added: ReadonlyArray<string>) =>
  ["@@ -10,2 +10,3 @@", " const a = 1;", ...added.map((line) => `+${line}`), " const b = 2;"].join(
    "\n",
  );
const modified = (path: string, ...added: ReadonlyArray<string>): ChangedFile => ({
  status: "M",
  path,
  patch: patch(...added),
});

describe("upstream guard", () => {
  it("fails an unmarked hunk in upstream code and passes a marked one", () => {
    expect(findViolations([modified(UPSTREAM_FILE, "const glass = true;")], upstream, "")).toEqual([
      { kind: "marker", file: UPSTREAM_FILE, line: 11 },
    ]);
    expect(
      findViolations([modified(UPSTREAM_FILE, "const glass = true; // nuko: Glass")], upstream, ""),
    ).toEqual([]);
  });

  it("fails an unmarked deletion, an array item and a removed marker in upstream code", () => {
    const edit = (...lines: ReadonlyArray<string>): ChangedFile => ({
      status: "M",
      path: UPSTREAM_FILE,
      patch: ["@@ -10,3 +10,3 @@", " const a = [", ...lines, " ];"].join("\n"),
    });
    const dynamicImport: ChangedFile = {
      status: "M",
      path: UPSTREAM_FILE,
      patch: ["@@ -1,3 +1,3 @@", ' import("./worker.ts").then(run);', "-run(1);", "+run(2);"].join(
        "\n",
      ),
    };
    const nearImport: ChangedFile = {
      status: "M",
      path: UPSTREAM_FILE,
      patch: [
        "@@ -1,3 +1,4 @@",
        ' import { x } from "./x.ts";',
        " const a = [",
        "+  NUKO_GLASS,",
        " ];",
      ].join("\n"),
    };
    const changed = [
      dynamicImport,
      nearImport,
      edit("-  'grove',"),
      edit("+  NUKO_GLASS,"),
      edit("-  x, // nuko: Glass", "+  x,"),
    ];
    expect(findViolations(changed, upstream, "").map((violation) => violation.kind)).toEqual(
      Array(5).fill("marker"),
    );
  });

  it("needs no marker for an added import or in an upstream test file", () => {
    const changed: Array<ChangedFile> = [
      {
        status: "M",
        path: UPSTREAM_FILE,
        patch: [
          "@@ -1,2 +1,3 @@",
          " import {",
          "+  NUKO_GLASS_THEME_ID,",
          ' } from "./x.ts";',
        ].join("\n"),
      },
      modified("apps/server/src/environmentTheme.test.ts", 'it("sets Glass", () => {});'),
      {
        status: "M",
        path: UPSTREAM_FILE,
        patch: [
          "@@ -1,3 +1,3 @@",
          " import {",
          "   x,",
          '-} from "./old.ts";',
          '+} from "./new.ts";',
          " const a = 1;",
        ].join("\n"),
      },
    ];
    expect(findViolations(changed, new Set([...upstream, changed[1]!.path]), "")).toEqual([]);
  });

  it("needs no marker in a file upstream does not have", () => {
    const nuko = modified("apps/server/src/nuko/botProjectsTool.ts", "const glass = true;");
    expect(findViolations([nuko], upstream, "")).toEqual([]);
  });

  it("fails a change to an upstream eval case file but not to nuko.ndjson", () => {
    const changed: Array<ChangedFile> = [
      { status: "D", path: "evals/mcp-tool-use/cases/orchestration.ndjson", patch: "" },
      modified("evals/thread-titles/cases.ts", "{}"),
      modified("evals/mcp-tool-use/cases/nuko.ndjson", "{}"),
    ];
    expect(findViolations(changed, upstream, "")).toEqual([
      { kind: "eval-case", file: "evals/mcp-tool-use/cases/orchestration.ndjson" },
      { kind: "eval-case", file: "evals/thread-titles/cases.ts" },
    ]);
  });

  it("fails a removed IF NOT EXISTS but not a reindented guarded table", () => {
    const edit = (...lines: ReadonlyArray<string>): ChangedFile => ({
      status: "M",
      path: "apps/server/src/nuko/store.ts",
      patch: ["@@ -10,3 +10,3 @@", " sql`CREATE TABLE", ...lines, " nuko_x (id TEXT)`;"].join("\n"),
    });
    expect(findViolations([edit("-  IF NOT EXISTS")], upstream, "")).toEqual([
      { kind: "table", file: "apps/server/src/nuko/store.ts", line: 10 },
    ]);
    expect(findViolations([edit("-IF NOT EXISTS", "+  IF NOT EXISTS")], upstream, "")).toEqual([]);
  });

  it("fails a Nuko table created without IF NOT EXISTS", () => {
    const changed = [
      modified("apps/server/src/nuko/store.ts", "sql`CREATE", "TABLE nuko_boxes (id TEXT)`;"),
      modified(
        "apps/server/src/nuko/other.ts",
        "sql`CREATE TABLE IF NOT EXISTS nuko_x (id TEXT)`;",
      ),
    ];
    expect(findViolations(changed, upstream, "")).toEqual([
      { kind: "table", file: "apps/server/src/nuko/store.ts", line: 11 },
    ]);
  });

  it("asks for an Evals line when model-facing text changes", () => {
    const rules = modified("apps/server/src/nuko/approvalRules.ts", "const text = '';");
    const titles = modified("packages/provider-core/src/server/textGenerationPrompts.ts", "x;");
    expect(findViolations([rules, titles], upstream, "Evals:\n## Verification")).toEqual([
      { kind: "evals", file: "apps/server/src/nuko/approvalRules.ts" },
      { kind: "evals", file: "packages/provider-core/src/server/textGenerationPrompts.ts" },
    ]);
    expect(findViolations([rules], upstream, "Evals: approval-rules 7/7")).toEqual([]);
  });

  it("fails a raised or added comment budget and passes a lowered one", () => {
    const budget: ChangedFile = {
      status: "M",
      path: "oxlint-plugin-t3code/nuko-comment-budget.json",
      patch: [
        "@@ -1,4 +1,4 @@",
        " {",
        '-  "apps/server/src/nuko/a.ts": 3,',
        '+  "apps/server/src/nuko/a.ts": 2,',
        '-  "apps/server/src/nuko/b.ts": 1,',
        '+  "apps/server/src/nuko/b.ts": 4,',
        '+  "apps/server/src/nuko/c.ts": 1,',
        " }",
      ].join("\n"),
    };
    expect(findViolations([budget], upstream, "")).toEqual([
      { kind: "comments", file: "apps/server/src/nuko/b.ts" },
      { kind: "comments", file: "apps/server/src/nuko/c.ts" },
    ]);
  });

  it("lets PR body lines waive each named kind", () => {
    const changed = [
      modified(UPSTREAM_FILE, "const glass = true;"),
      modified("apps/server/src/nuko/approvalRules.ts", "const text = '';"),
    ];
    const body =
      "Upstream-guard-waiver: marker catch-up PR\nUpstream-guard-waiver: evals comment edit";
    expect(findViolations(changed, upstream, body)).toEqual([]);
  });

  it("splits one diff into each file's own patch", () => {
    const section = (path: string, ...lines: ReadonlyArray<string>) =>
      [`diff --git a/${path} b/${path}`, "@@ -1 +1 @@", ...lines, ""].join("\n");
    const quoting = section("a b.ts", "+diff --git a/x b/x", " diff --git a/y b/y");
    const removedLink = section("link", "-target");
    const addedFile = section("link", "+text");
    const last = section("z.ts", "+last");
    expect([...patchesByHeader(quoting + removedLink + addedFile + last)]).toEqual([
      ["diff --git a/a b.ts b/a b.ts", quoting],
      ["diff --git a/link b/link", removedLink + addedFile],
      ["diff --git a/z.ts b/z.ts", last],
    ]);
    expect(patchesByHeader("").size).toBe(0);
  });

  it("keeps a file whose name is a pattern apart from the file it matches", () => {
    const route = "diff --git a/[id].ts b/[id].ts\n@@ -0,0 +1 @@\n+export const a = 1;\n";
    const table = "diff --git a/d.ts b/d.ts\n@@ -0,0 +1 @@\n+sql`CREATE TABLE nuko_x (id TEXT)`;\n";
    const patches = patchesByHeader(route + table);
    const changed = ["[id].ts", "d.ts"].map((path): ChangedFile => ({
      status: "A",
      path,
      patch: patchOf(patches, path, () => expect.unreachable(`read ${path} on its own`)),
    }));
    expect(findViolations(changed, upstream, "")).toEqual([
      { kind: "table", file: "d.ts", line: 1 },
    ]);
    expect(patchOf(patches, 'a "b".ts', () => "read on its own")).toBe("read on its own");
  });
});
