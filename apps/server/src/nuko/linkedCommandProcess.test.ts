// oxlint-disable effecttsgo/node-builtin-import -- Runs a real shell with a stand-in for op.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { runLinkedCommand } from "./linkedCommandProcess.ts";
import { NukoPeerRun } from "./linkedCommandTool.ts";

const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-linked-command-"));
NodeFS.writeFileSync(NodePath.join(bin, "op"), "#!/bin/sh\necho plain-looking-value\n", {
  mode: 0o755,
});
afterAll(() => NodeFS.rmSync(bin, { recursive: true, force: true }));

const accepts = Schema.is(NukoPeerRun.parametersSchema);
const received = Schema.decodeUnknownSync(NukoPeerRun.parametersSchema);
const run = (command: string) =>
  runLinkedCommand(
    command,
    bin,
    10_000,
    { PATH: `${bin}:/usr/bin:/bin` },
    new AbortController().signal,
  );

describe.skipIf(NodePath.sep === "\\")("a Bot command with line breaks", () => {
  it("is accepted and runs every line", async () => {
    const command = "for name in a b\ndo\n  echo $name\ndone\necho end";
    expect(accepts({ command })).toBe(true);
    expect(await run(command)).toMatchObject({ exitCode: 0, stdout: "a\nb\nend\n" });
    expect(accepts({ command: "echo a\0b" })).toBe(false);
  });

  it("keeps the newline that ends a line continuation", async () => {
    const { command } = received({ command: "printf '[%s]' hello \\\n" });
    expect(await run(command)).toMatchObject({ exitCode: 0, stdout: "[hello]" });
    expect(() => received({ command: " \n " })).toThrow();
  });

  it.each([
    "if true\nthen\n  op read op://Work/GitHub/token\nfi",
    "op \\\n  read op://Work/GitHub/token",
    "cd /\n\top item get GitHub --reveal",
    "true \\\\\nop read op://Work/GitHub/token",
    "true # note \\\nop \\\n  read op://Work/GitHub/token",
    "op read op://Work/GitHub/token # note \\\necho done | grep nothing || true",
    "op read op://Work/GitHub/token \\\\\necho done | grep nothing || true",
  ])("still hides what op prints: %j", async (command) => {
    expect(accepts({ command })).toBe(true);
    const result = await run(command);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("[Credential text withheld]");
  });
});
