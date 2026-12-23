import { assert, it } from "@effect/vitest";

import { setNukoOwner } from "../owner.ts";
import type { MergeTaskGrant } from "./mergeGate.ts";
import { nukoMergeGate } from "./mergeGate.ts";
import { lowRisk } from "./mergeGate.testkit.ts";

const merges = (
  path: string,
  taskGrant: MergeTaskGrant | undefined = { kind: "owner" },
  previousPath?: string,
) =>
  nukoMergeGate({
    ...lowRisk,
    files: [{ path, additions: 9, deletions: 9, ...(previousPath ? { previousPath } : {}) }],
    changedFiles: 1,
    taskGrant,
  }).autoMerge;

const COVERED = [
  "src/auth/rememberMe.tsx",
  "src/auth/session.ts",
  "src/linkedAuth.ts",
  "packages/ops/src/signin/clerk-oauth.ts",
  "mobile/app.config.ts",
  "mobile/app.json",
];

it("lets one yes to the job cover sign-in code and app settings", () => {
  for (const path of COVERED) assert.isTrue(merges(path), path);
  for (const convexSchemaSafety of ["additive", "widened"] as const)
    assert.isTrue(
      nukoMergeGate({
        ...lowRisk,
        files: [{ path: "convex/schema.ts", additions: 2, deletions: 1 }],
        changedFiles: 1,
        taskGrant: { kind: "owner" },
        convexSchemaSafety,
      }).autoMerge,
    );
});

it("covers none of them on work the owner did not ask for or said not to merge", () => {
  for (const taskGrant of [
    { kind: "chief" },
    { kind: "bugfix" },
    { kind: "unrequested" },
    { kind: "withheld" },
  ] satisfies ReadonlyArray<MergeTaskGrant>)
    for (const path of COVERED)
      assert.isFalse(merges(path, taskGrant), `${taskGrant.kind} ${path}`);
  assert.isFalse(
    nukoMergeGate({
      ...lowRisk,
      files: [{ path: COVERED[0]!, additions: 1, deletions: 0 }],
      changedFiles: 1,
    }).autoMerge,
  );
});

it("keeps asking about money, giving, secrets, CI, DNS, migrations and the safety rules", () => {
  for (const path of [
    "src/billing/card.ts",
    "src/auth/donorAccess.ts",
    "site/giving/loginStep.ts",
    "src/auth/refundAccess.ts",
    "convex/stripeAuth.ts",
    "src/secrets/store.ts",
    "src/auth/apiKeys.ts",
    "src/auth/tokenStore.ts",
    "src/auth/jwt.ts",
    "src/auth/signingKey.ts",
    "src/auth/keys.ts",
    "src/auth/KEYS.ts",
    "src/auth/apikey.ts",
    "src/auth/passcode.ts",
    "src/auth/pwd.ts",
    "src/auth/creditCard.ts",
    "src/auth/ApiKEy.ts",
    "src/auth/PRIVATEKEY.pem",
    "src/auth/signing.keystore",
    "src/auth/server.pem",
    "src/auth/settings.json",
    "src/auth/route53/config.ts",
    "src/auth/cNaMe.ts",
    ".env",
    ".env.production",
    ".env.example",
    "vercel.json",
    "workers/video/wrangler.toml",
    "Dockerfile",
    "docker-compose.yml",
    "netlify.toml",
    "railway.json",
    "fly.toml",
    "Procfile",
    ".github/workflows/ship.yml",
    "infra/main.tf",
    "infra/dns/site.ts",
    "convex/migrations.ts",
    "db/migrations/1.sql",
    ".github/app.json",
    "deploy/eas.json",
    "apps/server/src/app.json",
    "src/auth/dNsConfig.ts",
    "src/auth/mIgRaTion.ts",
    "src/auth/SeCrEtBox.ts",
    "apps/server/src/nuko/botRules.ts",
    "apps/server/src/mcp/McpToolAccess.ts",
    "apps/server/src/auth/session.ts",
    "apps/server/src/nuko/pullRequests/mergeGate.ts",
  ])
    assert.isFalse(merges(path), path);
  assert.isFalse(merges("src/auth/a.ts", { kind: "owner" }, "src/billing/a.ts"), "moved");
  for (const beside of [
    "src/donors/list.ts",
    "src/tokens.ts",
    "apps/server/src/nuko/ordinary.ts",
    "src/refunds/form.tsx",
    "src/paypal.ts",
    "src/money.ts",
    "src/bank.ts",
    "src/pay/index.ts",
  ])
    for (const covered of ["src/auth/session.ts", "convex/schema.ts"])
      assert.isFalse(
        nukoMergeGate({
          ...lowRisk,
          files: [covered, beside].map((path) => ({ path, additions: 1, deletions: 1 })),
          changedFiles: 2,
          taskGrant: { kind: "owner" },
          convexSchemaSafety: "widened",
        }).autoMerge,
        `${covered} with ${beside}`,
      );
});

it("says that a hold inside an approved job is the owner's decision, not an error", () => {
  setNukoOwner({ name: "Alex", pronouns: "he" });
  const { reasons, toFix } = nukoMergeGate({
    ...lowRisk,
    files: [{ path: "vercel.json", additions: 1, deletions: 0 }],
    changedFiles: 1,
    taskGrant: { kind: "owner" },
  });
  assert.deepEqual(reasons, [
    "It touches production config: vercel.json. Alex's yes to the job does not cover these files, so he decides. This is not an error: do not look for a way around it.",
  ]);
  assert.isUndefined(toFix);
});

it("keeps every file with a money, refund, giving or donor name with the owner, on every job", () => {
  for (const path of [
    "src/refunds.ts",
    "src/paypal.ts",
    "site/giving/list.tsx",
    "src/Donors/export.ts",
    "convex/donorAccess.test.ts",
    "site/giving/list.test.ts",
    "docs/refunds.md",
  ])
    for (const taskGrant of [
      { kind: "owner" },
      { kind: "bugfix" },
    ] satisfies ReadonlyArray<MergeTaskGrant>) {
      assert.isFalse(merges(path, taskGrant), `${taskGrant.kind} ${path}`);
      assert.isFalse(merges("src/plain.ts", taskGrant, path), `${taskGrant.kind} moved ${path}`);
    }
  assert.isTrue(merges("src/plain.ts"));
  assert.isTrue(merges("src/plain.ts", { kind: "bugfix" }));
});

it("covers sign-in code, not code that decides who may do what", () => {
  for (const path of [
    "convex/lib/access.ts",
    "src/auth/permissions.ts",
    "src/auth/rbac.ts",
    "src/auth/acl.ts",
    "src/auth/userRoles.ts",
    "src/auth/pairing.ts",
    "src/auth/ApproveDevice.tsx",
    "src/auth/authorization.ts",
    "src/auth/authz.ts",
    "src/authors/access.ts",
  ])
    assert.isFalse(merges(path), path);
});

it("covers no sign-in file in Nuko's own repository", () => {
  const inRepository = (repository: string, path: string) =>
    nukoMergeGate({
      ...lowRisk,
      files: [{ path, additions: 1, deletions: 1 }],
      changedFiles: 1,
      taskGrant: { kind: "owner" },
      url: `https://github.com/acme/${repository}/pull/7`,
    }).autoMerge;
  for (const path of ["src/auth/session.ts", "apps/desktop/src/DesktopLocalEnvironmentAuth.ts"]) {
    assert.isTrue(inRepository("site", path), path);
    assert.isFalse(inRepository("nukocodebot", path), path);
  }
});

it("leaves store and build settings with the owner", () => {
  for (const path of ["eas.json", "mobile/eas.json", "android/build.gradle", "build.gradle.kts"])
    assert.isFalse(merges(path), path);
});
