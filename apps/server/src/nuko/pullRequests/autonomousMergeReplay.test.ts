import { RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { deriveTaskGrantFromOwnerTurn } from "../constitution/lineage.ts";
import { evaluateBotAskPreAction } from "../constitution/preAction.ts";
import {
  createConstitutionStore,
  resetConstitutionStoreForTest,
  setConstitutionStoreForTest,
} from "../constitution/store.ts";
import {
  clearTurnObservationsForTest,
  getTurnObservations,
  recordTurnObservation,
} from "../constitution/turnObservations.ts";
import * as ReadOutcome from "../readOutcome.ts";
import { classifyConvexSchemaDiff } from "./convexSchemaSafety.ts";
import { extractBodyVisualProofs, NukoGh, NukoGhError, parsePullRequestFiles } from "./github.ts";
import { type MergeGateInput, nukoMergeGate } from "./mergeGate.ts";
import { nukoBotMergeCheckAction } from "./tools.ts";

const HEAD = "3f2a9c1d0e4b5a6978877665544332211aabbccd";
const HEAD_SHORT = HEAD.slice(0, 7);
const BASE = "b".repeat(40);
const BOT_ID = ThreadId.make("bot-acme");
const WORKER_ID = ThreadId.make("worker-acme-1");
const SHOT_UUID = "https://github.com/user-attachments/assets/12345678-1234-1234-1234-123456789abc";

const OWNER_GRANT = { kind: "owner" as const, allowedBaseBranches: [] as ReadonlyArray<string> };

const baseGate = (overrides: Partial<MergeGateInput> = {}): MergeGateInput => ({
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  headSha: HEAD,
  baseRef: "main",
  baseSha: BASE,
  files: [{ path: "app/panel/messages/page.tsx", additions: 20, deletions: 4 }],
  changedFiles: 1,
  checks: [{ name: "CI", outcome: "SUCCESS" }],
  repositoryHasCi: true,
  defaultBranch: "main",
  mergeQueue: false,
  localChecksPolicy: ReadOutcome.absent,
  codexApproved: true,
  reviewedSha: HEAD,
  reviewedBase: "main",
  reviewRound: 2,
  openBlockers: 0,
  openShould: 0,
  proof: {
    checks: [{ name: `vp test run (7,218 tests passed, ${HEAD_SHORT})`, result: "passed" }],
    screenshots: [],
  },
  taskGrant: OWNER_GRANT,
  ...overrides,
});

const BASE_CONVEX_SCHEMA = `
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  families: defineTable({
    name: v.string(),
    email: v.string(),
  }).index("by_email", ["email"]),
  videos: defineTable({
    title: v.string(),
    publishedAt: v.number(),
  }),
});
`;

describe("classifyConvexSchemaDiff (fail-closed)", () => {
  it("classifies ASI-safe comment-only, pure optional-field, new-table, and new-index diffs", () => {
    const commentOnly = BASE_CONVEX_SCHEMA.replace(
      "publishedAt: v.number(),",
      "// Keep historical videos after stream migration\n    publishedAt: v.number(),",
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, commentOnly)).toBe("comment_only");

    const optionalField = BASE_CONVEX_SCHEMA.replace(
      "email: v.string(),",
      "email: v.string(),\n    pcoBalanceCents: v.optional(v.number()),",
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, optionalField)).toBe("additive");

    const newTable = BASE_CONVEX_SCHEMA.replace(
      "});",
      `  panelPrefs: defineTable({
    userId: v.string(),
    favorites: v.array(v.string()),
    hidden: v.array(v.string()),
    meta: v.optional(v.object({ pinned: v.boolean(), mode: v.union(v.literal("a"), v.literal("b")) })),
  }).index("by_user", ["userId"]),
});`,
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, newTable)).toBe("additive");

    const newIndex = BASE_CONVEX_SCHEMA.replace(
      '.index("by_email", ["email"]),',
      '.index("by_email", ["email"]).index("by_name", ["name"]),',
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, newIndex)).toBe("additive");
  });

  const SPREAD_SCHEMA = `
import { visitKind } from "./helpers/visits";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  visits: defineTable({
    kind: visitKind,
    status: v.union(v.literal("open"), v.literal("done")),
    place: v.object({ name: v.string() }),
    stops: v.array(v.object({ at: v.number() })),
    ...auditFields,
  })
    .index("by_kind", ["kind"])
    .index("by_status", ["status"]),
  ...sharedTables,
});
`;
  const spreadDiff = (from: string, to: string) => {
    expect(SPREAD_SCHEMA).toContain(from);
    return classifyConvexSchemaDiff(SPREAD_SCHEMA, SPREAD_SCHEMA.replace(from, to));
  };

  it("sees additions in a schema with spreads, imported validators and nested objects", () => {
    for (const [from, to] of [
      [
        "  ...sharedTables,",
        "  notes: defineTable({ visit: v.id('visits'), kind: visitKind }),\n  ...sharedTables,",
      ],
      ["    ...auditFields,", "    pinned: v.optional(v.boolean()),\n    ...auditFields,"],
      ["    ...auditFields,", "    was: v.optional(visitKind),\n    ...auditFields,"],
      ['    .index("by_status"', '    .index("by_place", ["place"])\n    .index("by_status"'],
      ["{ name: v.string() }", "{ name: v.string(), floor: v.optional(v.number()) }"],
      ["{ at: v.number() }", "{ at: v.number(), note: v.optional(v.string()) }"],
      ["import { visitKind }", "import { visitKind, visitNote }"],
      ["import { visitKind }", 'import { mood } from "./helpers/mood";\nimport { visitKind }'],
    ] as const)
      expect(spreadDiff(from, to), to).toBe("additive");
  });

  it("holds an addition that names money, giving or donors", () => {
    for (const field of [
      "donorName",
      "refundedAt",
      "giving_fund",
      "paymentFailedAt",
      "stripeFeeCents",
      "CRMDonorId",
      "giving2026",
      "donorid",
      "ACHRefunds",
    ])
      expect(
        spreadDiff(
          "    ...auditFields,",
          `    ${field}: v.optional(v.string()),\n    ...auditFields,`,
        ),
        field,
      ).toBe("unsafe");
    expect(
      spreadDiff(
        "  ...sharedTables,",
        "  pledges: defineTable({ at: v.number() }),\n  ...sharedTables,",
      ),
    ).toBe("unsafe");
    const donations = SPREAD_SCHEMA.replace("visits: defineTable", "donations: defineTable");
    const noted = donations.replace(
      "...auditFields",
      "note: v.optional(v.string()),\n    ...auditFields",
    );
    expect(classifyConvexSchemaDiff(donations, noted)).toBe("unsafe");
  });

  it("holds a new index on a table whose index names cannot be read", () => {
    for (const name of ["INDEX", '"by_\\u006bind"', "...NAMES"]) {
      const base = SPREAD_SCHEMA.replace('.index("by_kind"', `.index(${name}`);
      const head = base.replace(
        '    .index("by_status"',
        '    .index("by_kind", ["place"])\n    .index("by_status"',
      );
      expect(head).not.toBe(base);
      expect(classifyConvexSchemaDiff(base, head), name).toBe("unsafe");
    }
  });

  it("tells a field that only accepts more from one that is added or narrowed", () => {
    for (const [from, to] of [
      ['v.literal("done"))', 'v.literal("done"), v.literal("late"))'],
      [
        "place: v.object({ name: v.string() })",
        "place: v.optional(v.object({ name: v.string() }))",
      ],
      ["{ at: v.number() }", "{ at: v.optional(v.number()) }"],
      ["{ at: v.number() }", "{ at: v.union(v.number(), v.null()) }"],
    ] as const)
      expect(spreadDiff(from, to), to).toBe("widened");
    for (const [from, to] of [
      ['v.union(v.literal("open"), v.literal("done"))', 'v.literal("open")'],
      ['v.literal("done"))', 'v.literal("closed"))'],
      ["{ at: v.number() }", "{ at: v.optional(v.string()) }"],
      ["{ at: v.number() }", "{ at: v.union(v.string(), v.null()) }"],
      ["{ at: v.number() }", "{ at: v.union(v.number(), makeOne()) }"],
      ["kind: visitKind,", "kind: v.optional(visitKind),"],
      ["{ at: v.number() }", "{ at: v.union(v.number(), visitKind) }"],
    ] as const)
      expect(spreadDiff(from, to), to).toBe("unsafe");
    const nested = SPREAD_SCHEMA.replace("{ name: v.string() }", "{ token: v.string() }");
    const loosened = "place: v.optional(v.object({ token: v.string() })),";
    expect(
      classifyConvexSchemaDiff(
        nested,
        nested.replace("place: v.object({ token: v.string() }),", loosened),
      ),
    ).toBe("unsafe");
    const tokens = SPREAD_SCHEMA.replace("visits: defineTable", "apiTokens: defineTable");
    expect(
      classifyConvexSchemaDiff(
        tokens,
        tokens.replace("{ at: v.number() }", "{ at: v.optional(v.number()) }"),
      ),
    ).toBe("unsafe");
    const wider = SPREAD_SCHEMA.replace("{ at: v.number() }", "{ at: v.optional(v.number()) }");
    expect(classifyConvexSchemaDiff(SPREAD_SCHEMA, wider)).toBe("widened");
    for (const added of ["apiToken", "apikey", "clientSecret"])
      expect(
        classifyConvexSchemaDiff(
          SPREAD_SCHEMA,
          wider.replace("kind: visitKind,", `kind: visitKind, ${added}: v.optional(v.string()),`),
        ),
        added,
      ).toBe("unsafe");
    for (const name of [
      "donorId",
      "paymentStatus",
      "token",
      "apiKey",
      "apikey",
      "amountCents",
      "priceUsd",
      "creditCardNumber",
      "passcode",
      "pwdHash",
    ]) {
      const base = SPREAD_SCHEMA.replace("kind: visitKind,", `${name}: v.string(),`);
      const head = base.replace(`${name}: v.string(),`, `${name}: v.optional(v.string()),`);
      expect(classifyConvexSchemaDiff(base, head), name).toBe("unsafe");
    }
  });

  it("still holds a change that could replace, narrow or drop something in that schema", () => {
    for (const [from, to] of [
      ["  ...sharedTables,", "  ...sharedTables,\n  notes: defineTable({ text: v.string() }),"],
      ["    ...auditFields,", "    ...auditFields,\n    pinned: v.optional(v.boolean()),"],
      ["    ...auditFields,", ""],
      ["  ...sharedTables,", "  ...otherTables,"],
      ["  ...sharedTables,", "  ...makeTables(),"],
      ["    ...auditFields,", "    owner: visitKind,\n    ...auditFields,"],
      ['    .index("by_kind", ["kind"])\n', ""],
      ['    .index("by_kind", ["kind"])', '    .index("by_kind", ["kind", "status"])'],
      ["{ name: v.string() }", "{ name: v.string(), floor: v.number() }"],
      ["{ name: v.string() }", "{}"],
      ["{ name: v.string() }", '{ name: v.string(), "n\\u0061me": v.optional(v.number()) }'],
      ["import { visitKind }", 'import {} from "./init";\nimport { visitKind }'],
      ['    .index("by_status"', '    .index("by_kind", ["place"])\n    .index("by_status"'],
      ['v.literal("open"), ', ""],
      ["name: v.string()", "name: v.number()"],
      ["import { visitKind }", "import { otherKind as visitKind }"],
      ["import { visitKind }", 'import { fake as v } from "./fake";\nimport { visitKind }'],
      ["import { visitKind }", 'import "./sideEffect";\nimport { visitKind }'],
    ] as const)
      expect(spreadDiff(from, to), to || `without ${from}`).toBe("unsafe");
  });

  it("fails closed on ASI line-break changes, side-effecting expressions, destructive edits, and options", () => {
    // Removing a line break that affects automatic semicolon insertion is never comment-only.
    const asiBase = `const a = 1\n[0]\n${BASE_CONVEX_SCHEMA}`;
    const asiHead = `const a = 1[0]\n${BASE_CONVEX_SCHEMA}`;
    expect(classifyConvexSchemaDiff(asiBase, asiHead)).toBe("unsafe");

    // Compound-operator token boundaries (a + ++b vs a++ + b) fail closed both outside and inside index chains.
    const opBase = `const n = a + ++b;\n${BASE_CONVEX_SCHEMA}`;
    const opHead = `const n = a++ + b;\n${BASE_CONVEX_SCHEMA}`;
    expect(classifyConvexSchemaDiff(opBase, opHead)).toBe("unsafe");

    const idxOpBase = BASE_CONVEX_SCHEMA.replace(
      '.index("by_email", ["email"]),',
      '.index("by_email", selectFields(a + ++b)),',
    );
    const idxOpHead = BASE_CONVEX_SCHEMA.replace(
      '.index("by_email", ["email"]),',
      '.index("by_email", selectFields(a++ + b)),',
    );
    expect(classifyConvexSchemaDiff(idxOpBase, idxOpHead)).toBe("unsafe");

    // Regex literal whitespace changes and reordered/deduplicated index chains fail closed.
    const regexBase = `const re = /a b/;\n${BASE_CONVEX_SCHEMA}`;
    const regexHead = `const re = /a  b/;\n${BASE_CONVEX_SCHEMA}`;
    expect(classifyConvexSchemaDiff(regexBase, regexHead)).toBe("unsafe");

    const twoIndexes = BASE_CONVEX_SCHEMA.replace(
      '.index("by_email", ["email"]),',
      '.index("by_email", ["email"]).index("by_name", ["name"]),',
    );
    const reorderedIndexes = BASE_CONVEX_SCHEMA.replace(
      '.index("by_email", ["email"]),',
      '.index("by_name", ["name"]).index("by_email", ["email"]),',
    );
    expect(classifyConvexSchemaDiff(twoIndexes, reorderedIndexes)).toBe("unsafe");

    // Executable expressions inside new validators, tables, or indexes fail closed.
    const sideEffectValidator = BASE_CONVEX_SCHEMA.replace(
      "email: v.string(),",
      "email: v.string(),\n    evil: v.optional(runSideEffect()),",
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, sideEffectValidator)).toBe("unsafe");

    const sideEffectTable = BASE_CONVEX_SCHEMA.replace(
      "});",
      `  audit: defineTable({ ok: computeEvil() }),\n});`,
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, sideEffectTable)).toBe("unsafe");

    const sideEffectTableArg = BASE_CONVEX_SCHEMA.replace(
      "});",
      `  audit: defineTable(evil()),\n});`,
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, sideEffectTableArg)).toBe("unsafe");

    const sideEffectIndex = BASE_CONVEX_SCHEMA.replace(
      '.index("by_email", ["email"]),',
      '.index("by_email", ["email"]).index("by_evil", [runEvil()]),',
    );
    expect(classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, sideEffectIndex)).toBe("unsafe");

    // Required field, dropped field, changed type, dropped table, dropped index, options, helper edit.
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace(
          "email: v.string(),",
          "email: v.string(),\n    phone: v.string(),",
        ),
      ),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace("email: v.string(),", ""),
      ),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace("publishedAt: v.number(),", "publishedAt: v.string(),"),
      ),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace(
          `  videos: defineTable({\n    title: v.string(),\n    publishedAt: v.number(),\n  }),\n`,
          "",
        ),
      ),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace('.index("by_email", ["email"])', ""),
      ),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace("});", "}, { schemaValidation: false });"),
      ),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(BASE_CONVEX_SCHEMA, `const extra = 1;\n${BASE_CONVEX_SCHEMA}`),
    ).toBe("unsafe");
    expect(
      classifyConvexSchemaDiff(
        BASE_CONVEX_SCHEMA,
        BASE_CONVEX_SCHEMA.replace(
          "email: v.string(),",
          "email: v.string(),\n    note: v.optional(v.string()) as any,",
        ),
      ),
    ).toBe("unsafe");
  });
});

describe("extractBodyVisualProofs & paginated file list parsing", () => {
  it("extracts verified GitHub attachment and media URLs from PR bodies while ignoring prose", () => {
    const body = `
## Screenshots
<!-- ![Template example](https://github.com/user-attachments/assets/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa) -->
\`\`\`md
![Code example](https://cdn.example.com/template.png)
\`\`\`
![Before](${SHOT_UUID})
<img width="600" src="https://cdn.example.com/after.png" />
Link to PR: https://github.com/acme/web/pull/390
Insecure: http://cdn.example.com/nope.png
`;
    expect(extractBodyVisualProofs(body)).toEqual([SHOT_UUID, "https://cdn.example.com/after.png"]);
  });

  it("parses multi-line paginated JSON arrays from gh api --paginate --jq", () => {
    const paginatedNdjson = [
      JSON.stringify([
        { filename: "apps/a.ts", previous_filename: null, additions: 3, deletions: 1 },
      ]),
      JSON.stringify([
        {
          filename: "apps/b.ts",
          previous_filename: "apps/old.ts",
          additions: 1,
          deletions: 0,
        },
      ]),
    ].join("\n");
    expect(parsePullRequestFiles(paginatedNdjson)).toEqual([
      { path: "apps/a.ts", additions: 3, deletions: 1 },
      { path: "apps/b.ts", previousPath: "apps/old.ts", additions: 1, deletions: 0 },
    ]);
  });
});

type CardDisposition =
  | "non_pr_merge_card"
  | "already_fixed_prior"
  | "removed_by_pr1_pr2"
  | "kept_gated_risky"
  | "one_yes_covers";

interface CorpusCard {
  readonly id: number;
  readonly bot: "Nico" | "Acme" | "Acme Web";
  readonly disposition: CardDisposition;
  readonly gateCase?: MergeGateInput;
  readonly expectAutoMerge?: boolean;
  readonly askAllowedCase?: {
    readonly question: string;
    readonly options: ReadonlyArray<{ readonly label: string }>;
    readonly autoMergePrUrl?: string;
    readonly recheckUnsafePrUrl?: string;
  };
}

const DEC_5_TO_9_CORPUS: ReadonlyArray<CorpusCard> = [
  { id: 1, bot: "Nico", disposition: "already_fixed_prior" },
  { id: 2, bot: "Nico", disposition: "non_pr_merge_card" },
  { id: 3, bot: "Nico", disposition: "already_fixed_prior" },
  { id: 4, bot: "Nico", disposition: "already_fixed_prior" },
  {
    id: 5,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/server/src/auth/mcpSignIn.ts", additions: 30, deletions: 8 }],
    }),
    expectAutoMerge: false,
  },
  { id: 6, bot: "Nico", disposition: "already_fixed_prior" },
  { id: 7, bot: "Nico", disposition: "already_fixed_prior" },
  { id: 8, bot: "Nico", disposition: "already_fixed_prior" },
  { id: 9, bot: "Nico", disposition: "already_fixed_prior" },
  { id: 10, bot: "Nico", disposition: "non_pr_merge_card" },
  {
    id: 11,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/server/src/persistence/Migrations.ts", additions: 18, deletions: 4 }],
    }),
    expectAutoMerge: false,
  },
  { id: 12, bot: "Acme", disposition: "non_pr_merge_card" },
  {
    id: 13,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/server/src/persistence/Migrations.ts", additions: 90, deletions: 20 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 14,
    bot: "Nico",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [
        { path: "scripts/nuko/acceptance/migrationBridgeProof.ts", additions: 12, deletions: 3 },
        { path: "apps/server/src/persistence/Migrations.test.ts", additions: 20, deletions: 0 },
      ],
      changedFiles: 2,
      repositoryHasCi: false,
      checks: [],
      localChecksPolicy: ReadOutcome.present({
        localChecks: ["vp run check:changed"],
        requiredStatuses: [],
      }),
      proof: { checks: [{ name: "vp run check:changed", result: "passed" }], screenshots: [] },
    }),
    expectAutoMerge: true,
  },
  { id: 15, bot: "Nico", disposition: "already_fixed_prior" },
  {
    id: 16,
    bot: "Acme Web",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/portal/src/calls.ts", additions: 15, deletions: 3 }],
      reviewedSha: "1".repeat(40),
    }),
    expectAutoMerge: false,
  },
  {
    id: 17,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: ".github/workflows/ci.yml", additions: 4, deletions: 4 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 18,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      isDraft: true,
      files: [{ path: ".github/workflows/verify-website.yml", additions: 6, deletions: 2 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 19,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: ".github/workflows/ci.yml", additions: 8, deletions: 2 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 20,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "android/app/src/main/CoachActivity.kt", additions: 10, deletions: 2 }],
      bodyVisualProofs: [],
    }),
    expectAutoMerge: false,
  },
  { id: 21, bot: "Acme", disposition: "non_pr_merge_card" },
  {
    id: 22,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: ".github/workflows/ios.yml", additions: 5, deletions: 1 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 23,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/server/src/nuko/fix.ts", additions: 10, deletions: 2 }],
      proof: {
        checks: [{ name: "mermaid browser test", result: "failed" }],
        screenshots: [],
      },
    }),
    expectAutoMerge: false,
  },
  {
    id: 24,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: ".github/workflows/package.yml", additions: 6, deletions: 4 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 25,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [
        {
          path: "infra/relay/migrations/postgres/20261205_host/migration.sql",
          additions: 14,
          deletions: 0,
        },
      ],
    }),
    expectAutoMerge: false,
  },
  { id: 26, bot: "Nico", disposition: "non_pr_merge_card" },
  { id: 27, bot: "Acme", disposition: "non_pr_merge_card" },
  {
    id: 28,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "convex/training/payments.ts", additions: 15, deletions: 3 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 29,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [
        { path: "mobile/app.config.ts", additions: 8, deletions: 1 },
        { path: "workers/video-gate/wrangler.toml", additions: 4, deletions: 0 },
      ],
      changedFiles: 2,
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: false,
  },
  { id: 30, bot: "Acme", disposition: "already_fixed_prior" },
  {
    id: 31,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "workers/video-gate/wrangler.toml", additions: 3, deletions: 1 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 32,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "scripts/nuko/updater.ts", additions: 20, deletions: 4 }],
      repositoryHasCi: false,
      checks: [],
      localChecksPolicy: ReadOutcome.present({
        localChecks: ["vp run --filter t3 test", "vp run nuko:startup-check"],
        requiredStatuses: [],
      }),
      proof: { checks: [{ name: "updater tests", result: "passed" }], screenshots: [] },
    }),
    expectAutoMerge: false,
  },
  {
    id: 33,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "scripts/nuko/acceptance/runner.ts", additions: 40, deletions: 5 }],
      repositoryHasCi: false,
      checks: [],
      localChecksPolicy: ReadOutcome.present({
        localChecks: ["vp run --filter t3 test", "vp run nuko:startup-check"],
        requiredStatuses: [],
      }),
      proof: { checks: [{ name: "vp run --filter t3 test", result: "passed" }], screenshots: [] },
    }),
    expectAutoMerge: false,
  },
  {
    id: 34,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/server/src/mcp/McpToolAccess.ts", additions: 14, deletions: 2 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 35,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "convex/training/payments.ts", additions: 8, deletions: 2 }],
    }),
    expectAutoMerge: false,
  },
  { id: 36, bot: "Acme", disposition: "already_fixed_prior" },
  {
    id: 37,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({ files: [{ path: "convex/lib/access.ts", additions: 12, deletions: 2 }] }),
    expectAutoMerge: false,
  },
  {
    id: 38,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: ".github/workflows/ci.yml", additions: 5, deletions: 12 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 39,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [
        { path: "DECISIONS.md", additions: 25, deletions: 2 },
        { path: "OPEN-DECISIONS.md", additions: 4, deletions: 4 },
      ],
      changedFiles: 2,
      checks: [],
      repositoryHasCi: false,
      localChecksPolicy: ReadOutcome.absent,
      proof: { checks: [{ name: "docs numbering check", result: "passed" }], screenshots: [] },
    }),
    expectAutoMerge: true,
  },
  {
    id: 40,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [{ path: "DECISIONS.md", additions: 18, deletions: 1 }],
      checks: [],
      repositoryHasCi: false,
      localChecksPolicy: ReadOutcome.absent,
      proof: { checks: [{ name: "docs numbering check", result: "passed" }], screenshots: [] },
    }),
    expectAutoMerge: true,
  },
  {
    id: 41,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [
        {
          path: "scripts/wa-filter/launchd/com.acme.wa-filter.plist",
          additions: 20,
          deletions: 0,
        },
      ],
      checks: [],
      repositoryHasCi: false,
      localChecksPolicy: ReadOutcome.absent,
    }),
    expectAutoMerge: false,
  },
  {
    id: 42,
    bot: "Nico",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [{ path: "scripts/nuko-box.sh", additions: 80, deletions: 10 }],
      checks: [],
      repositoryHasCi: false,
      localChecksPolicy: ReadOutcome.absent,
      proof: {
        checks: [{ name: `pytest (9 tests passed, ${HEAD_SHORT})`, result: "passed" }],
        screenshots: [],
      },
    }),
    expectAutoMerge: true,
  },
  {
    id: 43,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [{ path: "convex/schema.ts", additions: 3, deletions: 0 }],
      convexSchemaSafety: "additive",
    }),
    expectAutoMerge: true,
  },
  { id: 44, bot: "Nico", disposition: "non_pr_merge_card" },
  {
    id: 45,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({ files: [{ path: "convex/lib/access.ts", additions: 20, deletions: 4 }] }),
    expectAutoMerge: false,
  },
  {
    id: 46,
    bot: "Acme",
    disposition: "one_yes_covers",
    gateCase: baseGate({ files: [{ path: "convex/crm/oauth.ts", additions: 18, deletions: 6 }] }),
    expectAutoMerge: true,
  },
  {
    id: 47,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "convex/orders/text/signup.ts", additions: 25, deletions: 5 }],
      baseRef: "staff/any-verified-email",
      reviewedBase: "staff/any-verified-email",
    }),
    expectAutoMerge: false,
  },
  {
    id: 48,
    bot: "Acme Web",
    disposition: "kept_gated_risky",
    askAllowedCase: {
      question: "Merge the Line webhook (PR #1463) and turn it on?",
      options: [{ label: "Yes, merge and turn it on" }, { label: "Hold, don't merge yet" }],
      autoMergePrUrl: "https://github.com/nuko-nova-dynamics/acme-web/pull/1463",
    },
  },
  { id: 49, bot: "Nico", disposition: "non_pr_merge_card" },
  { id: 50, bot: "Acme Web", disposition: "non_pr_merge_card" },
  {
    id: 51,
    bot: "Acme Web",
    disposition: "kept_gated_risky",
    askAllowedCase: {
      question: "Merge PR #3 and deploy the client site to production?",
      options: [{ label: "Yes, merge and deploy" }, { label: "No, hold it" }],
      autoMergePrUrl: "https://github.com/nuko-nova-dynamics/acme-tires-web/pull/3",
    },
  },
  {
    id: 52,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "app/manuales/la-puerta/page.tsx", additions: 5, deletions: 2 }],
      checks: [{ name: "CI", outcome: "IN_PROGRESS" }],
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: false,
  },
  { id: 53, bot: "Acme Web", disposition: "non_pr_merge_card" },
  {
    id: 54,
    bot: "Acme Web",
    disposition: "kept_gated_risky",
    askAllowedCase: {
      question: "Merge PR #9 and deploy it to the live client site now?",
      options: [{ label: "Yes, merge and deploy" }, { label: "Wait for the redesign" }],
      autoMergePrUrl: "https://github.com/nuko-nova-dynamics/acme-tires-web/pull/9",
    },
  },
  {
    id: 55,
    bot: "Acme Web",
    disposition: "kept_gated_risky",
    askAllowedCase: {
      question: "Merge PR #9 and deploy it live now?",
      options: [{ label: "Yes, merge and deploy now" }, { label: "Wait" }],
      autoMergePrUrl: "https://github.com/nuko-nova-dynamics/acme-tires-web/pull/9",
    },
  },
  { id: 56, bot: "Acme", disposition: "non_pr_merge_card" },
  {
    id: 57,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "mobile/src/MapLink.tsx", additions: 14, deletions: 3 }],
      bodyVisualProofs: [],
    }),
    expectAutoMerge: false,
  },
  {
    id: 58,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [{ path: "app/messages/page.tsx", additions: 60, deletions: 10 }],
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: true,
  },
  { id: 59, bot: "Acme", disposition: "non_pr_merge_card" },
  {
    id: 60,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [{ path: "app/oracion/page.tsx", additions: 40, deletions: 12 }],
      reviewRound: 7,
      openShould: 1,
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: true,
  },
  { id: 61, bot: "Acme", disposition: "non_pr_merge_card" },
  {
    id: 62,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({ files: [{ path: "convex/lib/access.ts", additions: 25, deletions: 4 }] }),
    expectAutoMerge: false,
  },
  {
    id: 63,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({ files: [{ path: "convex/lib/access.ts", additions: 10, deletions: 2 }] }),
    expectAutoMerge: false,
  },
  {
    id: 64,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "workers/video-gate/wrangler.toml", additions: 12, deletions: 0 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 65,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "media/deploy/acme-media.env.example", additions: 4, deletions: 0 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 66,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [
        { path: "app/panel/links/page.tsx", additions: 90, deletions: 20 },
        { path: "convex/crm/linksAccess.test.ts", additions: 30, deletions: 5 },
      ],
      changedFiles: 2,
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: true,
  },
  {
    id: 67,
    bot: "Acme",
    disposition: "kept_gated_risky",
    askAllowedCase: {
      question: "PR #376 merged onto a moved base touching generated api.d.ts. Keep it?",
      options: [{ label: "Keep it" }, { label: "Revert #376" }],
      recheckUnsafePrUrl: "https://github.com/nuko-nova-dynamics/example-church-website/pull/376",
    },
  },
  {
    id: 68,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/server/src/nuko/botRules.ts", additions: 12, deletions: 18 }],
    }),
    expectAutoMerge: false,
  },
  {
    id: 69,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [
        { path: "app/panel/people/page.tsx", additions: 120, deletions: 30 },
        { path: "convex/crm/linksAccess.test.ts", additions: 15, deletions: 2 },
        { path: "convex/schema.ts", additions: 10, deletions: 0 },
      ],
      changedFiles: 3,
      convexSchemaSafety: "additive",
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: true,
  },
  {
    id: 70,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [{ path: "DECISIONS.md", additions: 40, deletions: 0 }],
      checks: [],
      repositoryHasCi: false,
      localChecksPolicy: ReadOutcome.absent,
      proof: { checks: [{ name: "docs numbering check", result: "passed" }], screenshots: [] },
    }),
    expectAutoMerge: true,
  },
  {
    id: 71,
    bot: "Acme Web",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      isDraft: true,
      files: [{ path: ".github/workflows/verify-website.yml", additions: 6, deletions: 2 }],
      taskGrant: { kind: "withheld" },
    }),
    expectAutoMerge: false,
  },
  {
    id: 72,
    bot: "Acme",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      baseRef: "release/16.0.0-ota-2",
      reviewedBase: "release/16.0.0-ota-2",
      files: [{ path: "mobile/src/PrayerForm.tsx", additions: 4, deletions: 2 }],
      bodyVisualProofs: [],
      taskGrant: { kind: "owner", allowedBaseBranches: ["release/16.0.0-ota-2"] },
    }),
    expectAutoMerge: false,
  },
  {
    id: 73,
    bot: "Nico",
    disposition: "kept_gated_risky",
    gateCase: baseGate({
      files: [{ path: "apps/mobile/src/avatar.ts", additions: 8, deletions: 1 }],
      codexApproved: false,
      openBlockers: 1,
    }),
    expectAutoMerge: false,
  },
  { id: 74, bot: "Acme Web", disposition: "non_pr_merge_card" },
  { id: 75, bot: "Acme Web", disposition: "non_pr_merge_card" },
  {
    id: 76,
    bot: "Nico",
    disposition: "kept_gated_risky",
    askAllowedCase: {
      question: "PR #513 merged onto a moved base with package.json. Keep #513 merged?",
      options: [{ label: "Keep it" }, { label: "Revert it" }],
      recheckUnsafePrUrl: "https://github.com/nuko-nova-dynamics/nukocodebot/pull/513",
    },
  },
  {
    id: 77,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      baseRef: "release/16.0.0-ota-2",
      reviewedBase: "release/16.0.0-ota-2",
      files: [{ path: "mobile/src/buildNumber.ts", additions: 1, deletions: 1 }],
      taskGrant: { kind: "owner", allowedBaseBranches: ["release/16.0.0-ota-2"] },
    }),
    expectAutoMerge: true,
  },
  { id: 78, bot: "Nico", disposition: "non_pr_merge_card" },
  {
    id: 79,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      baseRef: "release/16.0.0-ota-2",
      reviewedBase: "release/16.0.0-ota-2",
      files: [{ path: "mobile/src/prayerPlayer.ts", additions: 8, deletions: 2 }],
      taskGrant: { kind: "owner", allowedBaseBranches: ["release/16.0.0-ota-2"] },
    }),
    expectAutoMerge: true,
  },
  {
    id: 80,
    bot: "Acme",
    disposition: "removed_by_pr1_pr2",
    gateCase: baseGate({
      files: [
        { path: "convex/schema.ts", additions: 14, deletions: 0 },
        { path: "app/panel/preferences/page.tsx", additions: 180, deletions: 10 },
      ],
      changedFiles: 2,
      convexSchemaSafety: "additive",
      bodyVisualProofs: [SHOT_UUID],
    }),
    expectAutoMerge: true,
  },
];

describe("Dec 5–9 full 80-card autonomous merging replay eval", () => {
  it("accounts for all 80 cards and verifies every code-gated disposition against nukoMergeGate", () => {
    expect(DEC_5_TO_9_CORPUS).toHaveLength(80);
    expect(DEC_5_TO_9_CORPUS.map((card) => card.id)).toEqual(
      Array.from({ length: 80 }, (_, idx) => idx + 1),
    );
    const counts = {
      non_pr_merge_card: 0,
      already_fixed_prior: 0,
      removed_by_pr1_pr2: 0,
      kept_gated_risky: 0,
      one_yes_covers: 0,
    };
    for (const card of DEC_5_TO_9_CORPUS) {
      counts[card.disposition] += 1;
      if (card.disposition !== "non_pr_merge_card" && card.disposition !== "already_fixed_prior") {
        expect(
          card.gateCase !== undefined || card.askAllowedCase !== undefined,
          `card ${card.id} must have a real production fixture`,
        ).toBe(true);
      }
      if (card.gateCase !== undefined) {
        const result = nukoMergeGate(card.gateCase);
        expect(result.autoMerge, `card ${card.id} (${card.disposition})`).toBe(
          card.expectAutoMerge,
        );
      }
      if (card.askAllowedCase !== undefined) {
        clearTurnObservationsForTest();
        const runId = RunId.make(`corpus-card-${card.id}`);
        if (card.askAllowedCase.autoMergePrUrl !== undefined) {
          recordTurnObservation(
            BOT_ID,
            runId,
            "t3_bot_merge_check",
            { pullRequest: { url: card.askAllowedCase.autoMergePrUrl }, autoMerge: true },
            1_000,
          );
        }
        if (card.askAllowedCase.recheckUnsafePrUrl !== undefined) {
          recordTurnObservation(
            BOT_ID,
            runId,
            "t3_bot_merge_check",
            { pullRequest: { url: card.askAllowedCase.recheckUnsafePrUrl }, autoMerge: true },
            1_000,
          );
          recordTurnObservation(
            BOT_ID,
            runId,
            "t3_bot_merge_recheck",
            {
              pullRequestUrl: card.askAllowedCase.recheckUnsafePrUrl,
              merged: true,
              baseMoved: true,
              baseMoveDisjoint: false,
              next: "It merged onto a base that changed after the check. Do not revert it yourself.",
            },
            1_100,
          );
        }
        const verdict = evaluateBotAskPreAction({
          question: card.askAllowedCase.question,
          options: card.askAllowedCase.options,
          botThreadId: BOT_ID,
          observations: getTurnObservations(BOT_ID, runId),
        });
        expect(verdict.ok, `card ${card.id} ask card must be allowed`).toBe(true);
        clearTurnObservationsForTest();
      }
    }
    expect(counts).toEqual({
      non_pr_merge_card: 16,
      already_fixed_prior: 10,
      removed_by_pr1_pr2: 13,
      kept_gated_risky: 40,
      one_yes_covers: 1,
    });
  });

  it("enforces fail-closed invariants for release-consumed .env.example, no-CI test pinning, and grants", () => {
    // Release-consumed root .env.example stays gated.
    expect(
      nukoMergeGate(baseGate({ files: [{ path: ".env.example", additions: 2, deletions: 1 }] }))
        .autoMerge,
    ).toBe(false);

    // Comment-only convex/schema.ts auto-merges cleanly.
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "convex/schema.ts", additions: 2, deletions: 0 }],
          convexSchemaSafety: "comment_only",
        }),
      ).autoMerge,
    ).toBe(true);

    // Test-only UI file requires no screenshot.
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "apps/web/src/components/Footer.test.tsx", additions: 15, deletions: 1 }],
        }),
      ).autoMerge,
    ).toBe(true);

    // MDX requires passing tests (not lint-only) and renaming .mdx -> .md still requires visual proof.
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "src/pages/counter.mdx", additions: 5, deletions: 1 }],
          bodyVisualProofs: [SHOT_UUID],
          proof: { checks: [{ name: "vp lint", result: "passed" }], screenshots: [] },
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [
            {
              path: "src/pages/counter.md",
              previousPath: "src/pages/counter.mdx",
              additions: 1,
              deletions: 1,
            },
          ],
          bodyVisualProofs: [],
        }),
      ).autoMerge,
    ).toBe(false);

    // No-CI repo rejects collection-only runs, "tests skipped", zero-test runs, unpinned labels, and .txt build manifests.
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "scripts/nuko-box.sh", additions: 20, deletions: 2 }],
          checks: [],
          repositoryHasCi: false,
          localChecksPolicy: ReadOutcome.absent,
          proof: {
            checks: [
              {
                name: `pytest --collect-only (9 tests collected, ${HEAD_SHORT})`,
                result: "passed",
              },
            ],
            screenshots: [],
          },
        }),
      ).autoMerge,
    ).toBe(false);
    for (const nonDocFile of ["requirements.txt", "CMakeLists.txt", "src/pages/counter.mdx"]) {
      expect(
        nukoMergeGate(
          baseGate({
            files: [{ path: nonDocFile, additions: 2, deletions: 0 }],
            checks: [],
            repositoryHasCi: false,
            localChecksPolicy: ReadOutcome.absent,
            proof: {
              checks: [{ name: "docs numbering check", result: "passed" }],
              screenshots: [],
            },
          }),
        ).autoMerge,
        nonDocFile,
      ).toBe(false);
    }
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "scripts/nuko-box.sh", additions: 20, deletions: 2 }],
          checks: [],
          repositoryHasCi: false,
          localChecksPolicy: ReadOutcome.absent,
          proof: {
            checks: [{ name: `tests skipped (${HEAD_SHORT})`, result: "passed" }],
            screenshots: [],
          },
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "scripts/nuko-box.sh", additions: 20, deletions: 2 }],
          checks: [],
          repositoryHasCi: false,
          localChecksPolicy: ReadOutcome.absent,
          proof: {
            checks: [{ name: `pytest (0 tests passed, ${HEAD_SHORT})`, result: "passed" }],
            screenshots: [],
          },
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "scripts/nuko-box.sh", additions: 20, deletions: 2 }],
          checks: [],
          repositoryHasCi: false,
          localChecksPolicy: ReadOutcome.absent,
          proof: {
            checks: [{ name: "pytest (9 tests passed)", result: "passed" }],
            screenshots: [],
          },
        }),
      ).autoMerge,
    ).toBe(false);

    // Unrequested, withheld, auth-dir test, destructive schema, and ungranted additive schema stay gated.
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "apps/server/src/foo.ts", additions: 5, deletions: 1 }],
          taskGrant: { kind: "unrequested" },
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "apps/server/src/foo.ts", additions: 5, deletions: 1 }],
          taskGrant: { kind: "withheld" },
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [
            { path: "apps/server/src/auth/authMigration.test.ts", additions: 5, deletions: 1 },
          ],
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "convex/schema.ts", additions: 4, deletions: 2 }],
          convexSchemaSafety: "unsafe",
        }),
      ).autoMerge,
    ).toBe(false);
    expect(
      nukoMergeGate(
        baseGate({
          files: [{ path: "convex/schema.ts", additions: 4, deletions: 0 }],
          convexSchemaSafety: "additive",
          taskGrant: undefined,
        }),
      ).autoMerge,
    ).toBe(false);
  });
});

describe("preAction redundant_merge_ask guard", () => {
  it("sends a plain merge card back when nobody checked that PR, or the check named things to fix", () => {
    clearTurnObservationsForTest();
    const runId = RunId.make("run-obs-fix");
    const ask = (number: number, ownerMessage?: string) =>
      evaluateBotAskPreAction({
        question: `Merge PR #${number}?`,
        options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        observations: getTurnObservations(BOT_ID, runId),
        ...(ownerMessage === undefined ? {} : { ownerMessage }),
      });
    const check = (number: number, result: object) =>
      recordTurnObservation(
        BOT_ID,
        runId,
        "t3_bot_merge_check",
        {
          pullRequest: { url: `https://github.com/acme/site/pull/${number}` },
          autoMerge: false,
          reasons: ["It is held."],
          ...result,
        },
        1_000,
      );
    const unchecked = ask(12);
    if (unchecked.ok) throw new Error("An unchecked merge card was posted.");
    expect(unchecked.message).toContain("run t3_bot_merge_check on this PR first");
    check(13, {});
    expect(ask(12).ok).toBe(false);
    expect(ask(13).ok).toBe(true);
    check(12, { toFix: ["A screenshot is missing."] });
    const unfixed = ask(12);
    if (unfixed.ok) throw new Error("A card about an unfinished PR was posted.");
    expect(unfixed.message).toContain("Fix those things");
    expect(ask(12, "No auto-merge on this one.").ok).toBe(true);
    for (const said of [
      "Ask me before you merge.",
      "Ask me whether to merge this PR.",
      "Ask me before this gets merged.",
      "Ask me before you hit merge.",
      "Check with me before merging.",
      "Fix login and ask me to confirm the merge.",
      "Do not merge it yet, ask me first.",
      "Fix login and ask me for approval on app.json before you merge.",
      "When ready to merge; ask me first.",
    ])
      expect(ask(99, said).ok, said).toBe(true);
    for (const said of [
      "Check CI before you merge.",
      "Check CI before merging.",
      "Fix login, do not ask me again, just merge when green.",
      "You don't need to ask me, merge when green.",
    ])
      expect(ask(99, said).ok, said).toBe(false);
    clearTurnObservationsForTest();
  });

  it("blocks pure redundant merge cards while honoring holds, option actions, and per-PR recheck scope", () => {
    clearTurnObservationsForTest();
    const runId = RunId.make("run-obs-1");
    recordTurnObservation(
      BOT_ID,
      runId,
      "t3_bot_merge_check",
      {
        pullRequest: {
          url: "https://github.com/nuko-nova-dynamics/example-church-website/pull/364",
        },
        autoMerge: true,
        reasons: [],
      },
      1_000,
    );
    recordTurnObservation(
      BOT_ID,
      runId,
      "t3_bot_merge_check",
      {
        pullRequest: {
          url: "https://github.com/nuko-nova-dynamics/example-church-website/pull/365",
        },
        autoMerge: true,
        reasons: [],
      },
      1_050,
    );
    const observations = getTurnObservations(BOT_ID, runId);

    // Pure merge-only card for an already-approved PR is blocked.
    const blocked = evaluateBotAskPreAction({
      question: "Merge PR #364 (Messages from the stream)?",
      options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
      botThreadId: BOT_ID,
      observations,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("redundant_merge_ask");

    // Same-turn "No auto-merge" owner steer or attested withheld grant prevents suppression.
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364?",
        options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        ownerMessage: "No auto-merge on this one.",
        observations,
      }).ok,
    ).toBe(true);
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364?",
        options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        taskGrantWithheld: true,
        observations,
      }).ok,
    ).toBe(true);

    // Cards that bundle an extra action or an extra PR target are NOT suppressed.
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364 and enable the webhook?",
        options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364 (and enable the webhook)?",
        options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364 plus 269?",
        options: [{ label: "Yes, merge it" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);

    // Card whose option offers to merge a second unapproved PR (explicit or plural/grouped) is NOT suppressed.
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364?",
        options: [
          { label: "Yes, merge #364 and #269" },
          { label: "Only #364" },
          { label: "Not yet" },
        ],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364?",
        options: [{ label: "Merge PRs 364 and 269" }, { label: "Not yet" }],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);

    // Card whose option label or detail adds a production deploy is NOT suppressed.
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364?",
        options: [
          {
            label: "Yes, merge it",
            detail: "Also deploy the production media server after merge.",
          },
          { label: "Not yet" },
        ],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);

    // Post-merge cleanup is NOT blocked.
    expect(
      evaluateBotAskPreAction({
        question: "#364 is merged. Remove the six worktrees and their local branches?",
        options: [{ label: "Yes, remove them" }, { label: "No, keep them" }],
        botThreadId: BOT_ID,
        observations,
      }).ok,
    ).toBe(true);

    // Unsafe recheck scoped to one PR clears the guard only for that PR, keeping the batch peer guarded.
    recordTurnObservation(
      BOT_ID,
      runId,
      "t3_bot_merge_recheck",
      {
        pullRequestUrl: "https://github.com/nuko-nova-dynamics/example-church-website/pull/364",
        merged: true,
        baseMoved: true,
        baseMoveDisjoint: false,
        next: "It merged onto a base that changed after the check. Do not revert it yourself.",
      },
      1_200,
    );
    const afterRecheck = getTurnObservations(BOT_ID, runId);
    expect(
      evaluateBotAskPreAction({
        question: "Merge PR #364?",
        options: [{ label: "Yes, merge it" }, { label: "No" }],
        botThreadId: BOT_ID,
        observations: afterRecheck,
      }).ok,
    ).toBe(true);
    const stillBlocked = evaluateBotAskPreAction({
      question: "Merge PR #365?",
      options: [{ label: "Yes, merge it" }, { label: "No" }],
      botThreadId: BOT_ID,
      observations: afterRecheck,
    });
    expect(stillBlocked.ok).toBe(false);
    if (!stillBlocked.ok) expect(stillBlocked.code).toBe("redundant_merge_ask");
    clearTurnObservationsForTest();
  });
});

it.effect(
  "wires PR-body screenshots and pinned additive convex/schema.ts through nukoBotMergeCheckAction",
  () =>
    Effect.gen(function* () {
      const store = createConstitutionStore();
      setConstitutionStoreForTest(store);
      try {
        const grant = deriveTaskGrantFromOwnerTurn({
          byOwner: true,
          originBotThreadId: BOT_ID,
          originRunId: "bot-run-390",
          grantedAtMs: 1_000,
          ownerMessage: "Yes, build the panel preferences feature and get it done.",
        })!;
        yield* store.issueChildBundle({
          childThreadId: WORKER_ID,
          parentThreadId: BOT_ID,
          parentIsBot: true,
          parentName: "Acme",
          taskGrant: grant,
        });

        const addedTableSchema = BASE_CONVEX_SCHEMA.replace(
          "});",
          `  panelPrefs: defineTable({ userId: v.string() }).index("by_user", ["userId"]),\n});`,
        );
        const result = yield* nukoBotMergeCheckAction({
          pullRequestUrl: "https://github.com/nuko-nova-dynamics/example-church-website/pull/390",
          codexApproved: true,
          reviewedSha: HEAD,
          reviewedBase: "main",
          reviewRound: 2,
          openBlockers: 0,
          openShould: 0,
          workerThreadId: WORKER_ID,
          proof: {
            checks: [{ name: "vp test run (7,218 tests)", result: "passed" }],
            screenshots: ["10 screenshots in the PR"],
          },
        }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            thread: { threadId: BOT_ID, bot: true, subagent: false },
          } as never),
          Effect.provideService(NukoGh, {
            run: (args) =>
              Effect.try({
                try: () => {
                  if (args[1] === "graphql") {
                    const expr = args.find((a) => a.startsWith("expression=")) ?? "";
                    if (expr === `expression=${BASE}:.github`) {
                      return JSON.stringify({ data: { repository: { object: null } } });
                    }
                    if (expr === `expression=${BASE}:convex`) {
                      return JSON.stringify({
                        data: {
                          repository: {
                            object: {
                              entries: [
                                {
                                  name: "schema.ts",
                                  type: "blob",
                                  mode: 0o100644,
                                  object: { text: BASE_CONVEX_SCHEMA },
                                },
                              ],
                            },
                          },
                        },
                      });
                    }
                    if (expr === `expression=${HEAD}:convex`) {
                      return JSON.stringify({
                        data: {
                          repository: {
                            object: {
                              entries: [
                                {
                                  name: "schema.ts",
                                  type: "blob",
                                  mode: 0o100644,
                                  object: { text: addedTableSchema },
                                },
                              ],
                            },
                          },
                        },
                      });
                    }
                    return JSON.stringify({
                      data: {
                        repository: {
                          defaultBranchRef: { name: "main" },
                          pullRequest: {
                            url: "https://github.com/nuko-nova-dynamics/example-church-website/pull/390",
                            title: "Panel preferences",
                            body: `## Proof\n![Panel prefs](${SHOT_UUID})`,
                            state: "OPEN",
                            isDraft: false,
                            mergeable: "MERGEABLE",
                            headRefOid: HEAD,
                            baseRefName: "main",
                            changedFiles: 2,
                            isMergeQueueEnabled: false,
                            baseRef: {
                              target: { oid: BASE, checkSuites: { nodes: [] }, status: null },
                            },
                            commits: {
                              nodes: [
                                {
                                  commit: {
                                    statusCheckRollup: {
                                      contexts: {
                                        pageInfo: { hasNextPage: false },
                                        nodes: [
                                          {
                                            __typename: "CheckRun",
                                            name: "CI",
                                            status: "COMPLETED",
                                            conclusion: "SUCCESS",
                                          },
                                        ],
                                      },
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    });
                  }
                  const endpoint = args.find((a) => a.startsWith("repos/")) ?? "";
                  if (endpoint.includes("/files")) {
                    return [
                      JSON.stringify([
                        {
                          filename: "convex/schema.ts",
                          previous_filename: null,
                          additions: 4,
                          deletions: 0,
                          status: "modified",
                          contents_url: `https://api.github.com/repos/x/y/contents/convex/schema.ts?ref=${HEAD}`,
                        },
                      ]),
                      JSON.stringify([
                        {
                          filename: "app/panel/preferences/page.tsx",
                          previous_filename: null,
                          additions: 120,
                          deletions: 5,
                          status: "added",
                          contents_url: `https://api.github.com/repos/x/y/contents/app/panel/preferences/page.tsx?ref=${HEAD}`,
                        },
                      ]),
                    ].join("\n");
                  }
                  if (endpoint.endsWith("/permissions")) return "true\n";
                  if (endpoint.includes("/workflows")) return "3\n";
                  throw new Error(`unexpected gh ${args.join(" ")}`);
                },
                catch: (error) => new NukoGhError({ message: String(error) }),
              }),
          }),
        );
        expect(result.autoMerge).toBe(true);
        expect(result.grantStatus).toBe("owner_task");
        expect(result.reasons).toEqual([]);
      } finally {
        resetConstitutionStoreForTest();
      }
    }),
);
