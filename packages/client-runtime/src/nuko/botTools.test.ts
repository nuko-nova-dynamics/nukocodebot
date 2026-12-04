import type { NukoBotToolCheck, NukoBotTools } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  nukoBotToolsShowsIntro,
  nukoBotToolAddition,
  nukoBotToolPickable,
  nukoBotToolRowActions,
  nukoBotToolRowRemoval,
  nukoBotToolRows,
  nukoBotToolRowsOf,
  nukoBotToolSecretCandidate,
  nukoBotToolsEdit,
  nukoBotToolsShownStandby,
  nukoBotToolsSwitchLine,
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

describe("nukoBotToolRows", () => {
  it("lists the Bot's names in its own order, each with the check of the same name and source", () => {
    const checks = [
      { ...ready("secret", "LINEAR_TOKEN") },
      { ...missing("mcpServer", "sentry", "needsSignIn"), from: machine },
      // Same name, another source: not this Bot's linear.
      { ...ready("mcpServer", "linear"), from: machine },
      { ...ready("skill", "triage"), from: machine },
    ];
    expect(
      nukoBotToolRows(tools, checks).map((row) => [row.kind, row.name, row.check?.state ?? null]),
    ).toEqual([
      ["skill", "triage", "ready"],
      ["mcpServer", "linear", null],
      ["mcpServer", "sentry", "needsSignIn"],
      ["secret", "LINEAR_TOKEN", "ready"],
    ]);
  });
});

describe("nukoBotToolRowsOf", () => {
  it("lists what a machine checked, not the Bot's current names", () => {
    // Home replaced `triage` with `review` since the standby last answered.
    const answered = [
      { ...ready("skill", "triage"), from: machine },
      { ...ready("secret", "LINEAR_TOKEN") },
    ];
    expect(
      nukoBotToolRowsOf(answered).map((row) => [row.kind, row.name, row.check?.state ?? null]),
    ).toEqual([
      ["skill", "triage", "ready"],
      ["secret", "LINEAR_TOKEN", "ready"],
    ]);
  });
});

describe("nukoBotToolRowActions", () => {
  it("keeps remove on every row the user can edit, beside one fix button at most", () => {
    const allowed = {
      signIn: true,
      messageFirst: true,
      addSecret: true,
      tryAgain: true,
      remove: true,
    };
    const actionsOf = (
      check: NukoBotToolCheck | undefined,
      options: { allowed?: typeof allowed; canEdit?: boolean; live?: boolean } = {},
    ) =>
      nukoBotToolRowActions(
        { kind: "mcpServer", name: "linear", from: nuko, check },
        {
          activeProviderThreadId: options.live === false ? null : "provider-thread",
          allowed: options.allowed ?? allowed,
          canEdit: options.canEdit ?? true,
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
});

describe("Skills & tools edits", () => {
  it("adds and removes by name, with the whole set and its base for an older server", () => {
    const [skill, , server, secret] = nukoBotToolRows(tools, null);
    const removal = nukoBotToolRowRemoval(server!);
    expect(nukoBotToolsEdit(tools, removal)).toEqual({
      toolsChange: removal,
      tools: { ...tools, mcpServers: [{ name: "linear", from: nuko }] },
      toolsBase: tools,
    });
    const secretAdd = nukoBotToolAddition({ kind: "secret", name: "SENTRY_TOKEN" });
    expect(nukoBotToolsEdit(tools, secretAdd)).toEqual({
      toolsChange: secretAdd,
      tools: { ...tools, secrets: ["LINEAR_TOKEN", "SENTRY_TOKEN"] },
      toolsBase: tools,
    });
    const github = nukoBotToolAddition({
      kind: "mcpServer",
      choice: { name: "github", from: nuko },
    });
    expect(nukoBotToolsEdit(undefined, github)).toEqual({
      toolsChange: github,
      tools: { mcpServers: [{ name: "github", from: nuko }] },
      toolsBase: null,
    });
    // Removing the last name saves none.
    const one: NukoBotTools = { skills: [{ name: "triage", from: machine }] };
    expect(nukoBotToolsEdit(one, nukoBotToolRowRemoval(skill!))).toMatchObject({
      tools: null,
      toolsBase: one,
    });
    expect(nukoBotToolsEdit(tools, nukoBotToolRowRemoval(secret!)).tools?.secrets).toBeUndefined();
    // A page still showing 20 servers sends the name, which fits if one was removed since, and
    // the base alone, which an older server refuses instead of dropping the name unseen.
    const full: NukoBotTools = {
      mcpServers: Array.from({ length: 20 }, (_, index) => ({ name: `s${index}`, from: nuko })),
    };
    const twentieth = nukoBotToolAddition({
      kind: "mcpServer",
      choice: { name: "s20", from: nuko },
    });
    expect(nukoBotToolsEdit(full, twentieth)).toEqual({ toolsChange: twentieth, toolsBase: full });
  });

  it("offers only choices and secret names the Bot does not have yet", () => {
    expect(
      nukoBotToolPickable(tools, "mcpServer", [
        { name: "linear", from: nuko },
        { name: "linear", from: machine },
        { name: "github", from: nuko },
      ]).map((choice) => [choice.name, choice.from.kind]),
    ).toEqual([
      ["linear", "machine"],
      ["github", "nuko"],
    ]);
    expect(nukoBotToolSecretCandidate(" sentry_token ", tools)).toBe("SENTRY_TOKEN");
    expect(nukoBotToolSecretCandidate("linear_token", tools)).toBeNull();
    expect(nukoBotToolSecretCandidate("not a name", tools)).toBeNull();
  });
});

describe("nukoBotToolsSwitchLine", () => {
  it("says every tool works when all are ready", () => {
    expect(
      nukoBotToolsSwitchLine(
        Array.from({ length: 7 }, (_, index) => ready("skill", `skill-${index}`)),
        "Codex",
      ),
    ).toEqual({ allReady: true, text: "All 7 tools work on Codex" });
  });

  it("names the first tool that needs the user, and how many more", () => {
    const six = Array.from({ length: 6 }, (_, index) => ready("skill", `skill-${index}`));
    expect(
      nukoBotToolsSwitchLine([...six, missing("mcpServer", "sentry", "needsSignIn")], "Codex"),
    ).toEqual({ allReady: false, text: "6 work, sentry needs a sign-in on Codex" });
    expect(
      nukoBotToolsSwitchLine(
        [
          ready("skill", "triage"),
          missing("mcpServer", "github", "cantRun"),
          missing("secret", "LINEAR_TOKEN", "needsSecret"),
          missing("skill", "land", "notFound"),
        ],
        "Pi",
      )?.text,
    ).toBe("1 works, github can't run on Pi, and 2 more");
    expect(nukoBotToolsSwitchLine([], "Codex")).toBeNull();
  });
});

describe("nukoBotToolsShowsIntro", () => {
  it("keeps the chips for a home project that only offers servers", () => {
    const base = { onStandby: false, rows: [], homeRows: [], offered: [], canWrite: true };
    expect(nukoBotToolsShowsIntro(base)).toBe(true);
    expect(nukoBotToolsShowsIntro({ ...base, offered: ["linear"] })).toBe(false);
    expect(nukoBotToolsShowsIntro({ ...base, offered: ["linear"], canWrite: false })).toBe(true);
  });
});

describe("nukoBotToolsShownStandby", () => {
  it("opens a standby for a Bot with home skills and no saved picks, and not for an empty Bot", () => {
    const standby = { environmentId: "vps" };
    const homeProject = { environmentId: "home", projectId: "app" };
    expect(nukoBotToolsShownStandby({ homeProject }, [standby], "vps")).toBe(standby);
    expect(nukoBotToolsShownStandby({}, [standby], "vps")).toBeNull();
  });
});
