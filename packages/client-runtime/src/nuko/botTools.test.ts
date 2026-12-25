import type { NukoBotToolCheck, NukoBotTools } from "@t3tools/contracts/nuko/botTools";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoBotToolAddition,
  nukoBotToolPickable,
  nukoBotToolRowActions,
  nukoBotToolRowRemoval,
  nukoBotToolRows,
  nukoBotToolSecretCandidate,
  nukoBotToolsEdit,
} from "./botTools.ts";

const machine = { kind: "machine" } as const;
const nuko = { kind: "nuko" } as const;
const tools: NukoBotTools = {
  skills: [{ name: "triage", from: machine }],
  mcpServers: [
    { name: "linear", from: nuko },
    { name: "sentry", from: machine },
  ],
  secrets: ["LINEAR_TOKEN"],
};

const ready = (kind: NukoBotToolCheck["kind"], name: string): NukoBotToolCheck => ({
  kind,
  name,
  status: "ready",
  state: "ready",
  detail: "",
});
const missing = (
  kind: NukoBotToolCheck["kind"],
  name: string,
  state: NukoBotToolCheck["state"],
): NukoBotToolCheck => ({ kind, name, status: "missing", state, detail: "" });

describe("botTools", () => {
  it("matches checks by name and source in the Bot's own order", () => {
    const checks = [
      { ...ready("secret", "LINEAR_TOKEN") },
      { ...missing("mcpServer", "sentry", "needsSignIn"), from: machine },
      { ...ready("mcpServer", "linear"), from: machine },
      { ...ready("skill", "triage"), from: machine },
    ];
    expect(
      nukoBotToolRows(tools, checks).map((r) => [r.kind, r.name, r.check?.state ?? null]),
    ).toEqual([
      ["skill", "triage", "ready"],
      ["mcpServer", "linear", null],
      ["mcpServer", "sentry", "needsSignIn"],
      ["secret", "LINEAR_TOKEN", "ready"],
    ]);
  });

  it("derives fix and remove actions per row", () => {
    const allowed = {
      signIn: true,
      messageFirst: true,
      addSecret: true,
      tryAgain: true,
      remove: true,
    };
    const actionsOf = (
      check: NukoBotToolCheck | undefined,
      opts: { allowed?: typeof allowed; canEdit?: boolean; live?: boolean } = {},
    ) =>
      nukoBotToolRowActions(
        { kind: "mcpServer", name: "linear", from: nuko, check },
        {
          activeProviderThreadId: opts.live === false ? null : "provider-thread",
          allowed: opts.allowed ?? allowed,
          canEdit: opts.canEdit ?? true,
        },
      );
    const needsSecret = {
      ...missing("mcpServer", "linear", "needsSecret"),
      fix: "addSecret" as const,
      secret: "LINEAR_TOKEN",
    };
    const needsSignIn = {
      ...missing("mcpServer", "linear", "needsSignIn"),
      fix: "signIn" as const,
    };
    const notFound = { ...missing("mcpServer", "linear", "notFound"), fix: "remove" as const };
    expect(actionsOf(needsSecret)).toEqual({ fix: "addSecret", remove: true });
    expect(actionsOf(undefined)).toEqual({ fix: null, remove: true });
    expect(actionsOf(needsSignIn, { live: false })).toEqual({ fix: "messageFirst", remove: true });
    expect(actionsOf(needsSecret, { allowed: { ...allowed, addSecret: false } })).toEqual({
      fix: null,
      remove: true,
    });
    expect(actionsOf(notFound)).toEqual({ fix: "remove", remove: false });
    expect(actionsOf(needsSecret, { canEdit: false })).toEqual({ fix: "addSecret", remove: false });
  });

  it("computes incremental edits with base snapshots, caps at 20, and filters pickable choices/secrets", () => {
    const [skill, , server, secret] = nukoBotToolRows(tools, null);
    const removal = nukoBotToolRowRemoval(server!);
    expect(nukoBotToolsEdit(tools, removal)).toEqual({
      toolsChange: removal,
      tools: { ...tools, mcpServers: [{ name: "linear", from: nuko }] },
      toolsBase: tools,
    });
    const secretAdd = nukoBotToolAddition({ kind: "secret", name: "SENTRY_TOKEN" });
    expect(nukoBotToolsEdit(tools, secretAdd).tools?.secrets).toEqual([
      "LINEAR_TOKEN",
      "SENTRY_TOKEN",
    ]);
    expect(
      nukoBotToolsEdit(
        undefined,
        nukoBotToolAddition({ kind: "mcpServer", choice: { name: "github", from: nuko } }),
      ),
    ).toMatchObject({
      tools: { mcpServers: [{ name: "github", from: nuko }] },
      toolsBase: null,
    });
    const one: NukoBotTools = { skills: [{ name: "triage", from: machine }] };
    expect(nukoBotToolsEdit(one, nukoBotToolRowRemoval(skill!))).toMatchObject({
      tools: null,
      toolsBase: one,
    });
    expect(nukoBotToolsEdit(tools, nukoBotToolRowRemoval(secret!)).tools?.secrets).toBeUndefined();

    const full: NukoBotTools = {
      mcpServers: Array.from({ length: 20 }, (_, i) => ({ name: `s${i}`, from: nuko })),
    };
    const overCap = nukoBotToolAddition({ kind: "mcpServer", choice: { name: "s20", from: nuko } });
    expect(nukoBotToolsEdit(full, overCap)).toEqual({ toolsChange: overCap, toolsBase: full });

    expect(
      nukoBotToolPickable(tools, "mcpServer", [
        { name: "linear", from: nuko },
        { name: "linear", from: machine },
        { name: "github", from: nuko },
      ]).map((c) => [c.name, c.from.kind]),
    ).toEqual([
      ["linear", "machine"],
      ["github", "nuko"],
    ]);
    expect(nukoBotToolSecretCandidate(" sentry_token ", tools)).toBe("SENTRY_TOKEN");
    expect(nukoBotToolSecretCandidate("linear_token", tools)).toBeNull();
    expect(nukoBotToolSecretCandidate("not a name", tools)).toBeNull();
  });
});
