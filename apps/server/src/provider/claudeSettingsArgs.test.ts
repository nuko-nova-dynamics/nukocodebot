// oxlint-disable effecttsgo/node-builtin-import -- exercises real file modes and ownership.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  type PrivateSettingsHost,
  privateClaudeSettingsArgs,
  privateClaudeSettingsDirectory,
  writePrivateClaudeSettingsFile,
} from "./claudeSettingsArgs.ts";

const TOKEN = "dummy-proxy-token";
const WITH_ENV = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: TOKEN }, disableAllHooks: true });
// Linux and macOS CI run these as an ordinary user.
const UID = NodeFS.statSync(NodeOS.homedir()).uid;

const roots: Array<string> = [];
function runtimeDir() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-settings-args-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function host(run: string, over: Partial<PrivateSettingsHost> = {}): PrivateSettingsHost {
  return { env: { XDG_RUNTIME_DIR: run }, platform: "linux", uid: UID, ...over };
}

const posix = NodePath.sep === "/";

describe("privateClaudeSettingsArgs", () => {
  it.runIf(posix)("moves inline settings with env into a private file, in both flag forms", () => {
    const run = runtimeDir();
    const args = privateClaudeSettingsArgs(
      ["cli.js", "--settings", WITH_ENV, "--model", "m", `--settings=${WITH_ENV}`],
      (json) => writePrivateClaudeSettingsFile(json, host(run)),
    );
    expect(args.join(" ")).not.toContain(TOKEN);
    const file = args[2]!;
    expect(args).toEqual(["cli.js", "--settings", file, "--model", "m", `--settings=${file}`]);
    expect(NodePath.dirname(file)).toBe(NodePath.join(run, "nuko-claude-settings"));
    expect(NodeFS.readFileSync(file, "utf8")).toBe(WITH_ENV);
    expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
    expect(NodeFS.statSync(NodePath.dirname(file)).mode & 0o777).toBe(0o700);
    // Content-addressed: the second write reuses the file and leaves no temporary behind.
    expect(NodeFS.readdirSync(NodePath.dirname(file))).toEqual([NodePath.basename(file)]);
  });

  it("anchors /path file rules at the working directory, as inline settings did", () => {
    let written = "";
    privateClaudeSettingsArgs(
      [
        "--settings",
        JSON.stringify({
          env: { A: "1" },
          permissions: { deny: ["Read(/private/**)", "Read(//etc/**)", "Bash(/bin/ls)"] },
        }),
      ],
      (json) => ((written = json), "/file"),
      "/work/project",
    );
    expect(JSON.parse(written).permissions.deny).toEqual([
      "Read(//work/project/private/**)",
      "Read(//etc/**)",
      "Bash(/bin/ls)",
    ]);
    for (const [cwd, rule] of [
      ["C:\\Users\\a\\proj", "Read(//c/Users/a/proj/private/**)"],
      ["/work/proj[old]", "Read(//work/proj\\[old\\]/private/**)"],
    ] as const) {
      privateClaudeSettingsArgs(
        [
          "--settings",
          JSON.stringify({ env: { A: "1" }, permissions: { deny: ["Read(/private/**)"] } }),
        ],
        (json) => ((written = json), "/file"),
        cwd,
      );
      expect(JSON.parse(written).permissions.deny).toEqual([rule]);
    }
    // Claude Code does not match an escaped ?, * or backslash, and a Windows UNC path has no
    // rule form, so the launch stops instead of dropping the rule.
    const denyX = [
      "--settings",
      JSON.stringify({ env: { A: "1" }, permissions: { deny: ["Read(/x)"] } }),
    ];
    for (const [cwd, platform, advice] of [
      ["/work/proj?x", "linux", /folder without \*, \? or \\/],
      ["/work/proj*", "linux", /folder without \*, \? or \\/],
      ["\\\\server\\share\\proj", "win32", /mapped drive or local folder/],
      ["//server/share/proj", "win32", /mapped drive or local folder/],
    ] as const) {
      expect(() => privateClaudeSettingsArgs(denyX, () => "/file", cwd, platform)).toThrow(advice);
      expect(() => privateClaudeSettingsArgs(denyX, () => "/file", cwd, platform)).not.toThrow(
        /\/\/absolute/,
      );
      expect(() => privateClaudeSettingsArgs(denyX, () => "/file", cwd, platform)).not.toThrow(
        /drop|remove/i,
      );
    }
    // On Linux and macOS a leading // is an ordinary folder.
    privateClaudeSettingsArgs(denyX, (json) => ((written = json), "/file"), "//work/proj", "linux");
    expect(JSON.parse(written).permissions.deny).toEqual(["Read(//work/proj/x)"]);
  });

  it("leaves settings without env, file paths, and other arguments alone", () => {
    const args = ["--settings", '{"disableAllHooks":true}', "--settings=/home/u/px.json", "-p"];
    expect(
      privateClaudeSettingsArgs(args, () => {
        throw new Error("must not write");
      }),
    ).toEqual(args);
  });
});

describe("writePrivateClaudeSettingsFile", () => {
  it.runIf(posix)("refuses a directory that is a symlink", () => {
    const run = runtimeDir();
    const elsewhere = runtimeDir();
    NodeFS.symlinkSync(elsewhere, NodePath.join(run, "nuko-claude-settings"));
    expect(() => writePrivateClaudeSettingsFile(WITH_ENV, host(run))).toThrow(/not a directory/);
    expect(NodeFS.readdirSync(elsewhere)).toEqual([]);
  });

  it.runIf(posix)("refuses a directory another user owns", () => {
    const run = runtimeDir();
    expect(() => writePrivateClaudeSettingsFile(WITH_ENV, host(run, { uid: UID + 1 }))).toThrow(
      /another user owns it/,
    );
  });

  it("uses a per-user folder in the temporary directory without XDG_RUNTIME_DIR", () => {
    expect(
      privateClaudeSettingsDirectory({ env: {}, platform: "darwin", uid: 501, tmpdir: "/tmp" }),
    ).toBe(NodePath.join("/tmp", "nuko-claude-settings-501"));
  });
});
