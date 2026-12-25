// oxlint-disable effecttsgo/node-builtin-import -- A hand-run eval CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

import { type Case, covered, grade, isComplete, type Mark, readSentences } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    sentences: { type: "string" },
    model: { type: "string", default: "opus" },
    effort: { type: "string", default: "high" },
    case: { type: "string" },
    samples: { type: "string" },
    parallel: { type: "string", default: "8" },
    golden: {
      type: "string",
      default: NodePath.join(
        import.meta.dirname,
        "../../../apps/server/src/nuko/fixtures/promptSurface.golden.txt",
      ),
    },
  },
});
const { out, sentences } = values;
if (out === undefined) throw new Error("Use --out <directory>.");
const golden = NodePath.resolve(values.golden);
const rules = NodeFS.readFileSync(golden, "utf8")
  .split("=== botSessionInstructions (without 1Password) ===\n")[1]
  ?.split(/\n=== /)[0];
if (rules === undefined) throw new Error(`${golden} has no Bot rules.`);

const cases = (
  sentences === undefined
    ? NodeFS.readFileSync(NodePath.join(import.meta.dirname, "cases.ndjson"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Case)
    : readSentences(NodeFS.readFileSync(sentences, "utf8"))
).filter(({ id }) => values.case?.split(",").includes(id) ?? true);
if (cases.length === 0) throw new Error("No such case.");

const TIME_LIMIT_MS = 240_000;

const ask = (entry: Case) =>
  new Promise<ReadonlyArray<Mark> | null>((resolve) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "off-the-record-"));
    const file = (name: string, content: string) => {
      NodeFS.writeFileSync(NodePath.join(dir, name), content, { mode: 0o600 });
      return NodePath.join(dir, name);
    };
    const log = file("marks.ndjson", "");
    const server = NodeURL.fileURLToPath(import.meta.resolve("./server.ts"));
    const mcp = { mcpServers: { "t3-code": { command: "node", args: [server, golden, log] } } };
    const child = NodeChildProcess.spawn(
      "claude",
      [
        "-p",
        "--verbose",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--input-format=stream-json",
        "--output-format=stream-json",
        "--allowedTools=mcp__t3-code",
        "--setting-sources=",
        "--tools=",
        `--model=${values.model}`,
        `--effort=${values.effort}`,
        `--mcp-config=${file("mcp.json", JSON.stringify(mcp))}`,
        `--system-prompt-file=${file("rules.txt", rules)}`,
      ],
      {
        cwd: dir,
        env: { ...process.env, ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
        stdio: ["pipe", "pipe", "ignore"],
        timeout: TIME_LIMIT_MS,
      },
    );
    const waiting = [...entry.turns];
    let answers = 0;
    let failed = false;
    let rest = "";
    const send = () =>
      child.stdin.write(
        `${JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: `${waiting.shift()}\n\n[Message context: sent from: iPhone]`,
          },
        })}\n`,
      );
    child.stdin.on("error", () => (failed = true));
    child.on("error", () => (failed = true));
    child.stdout.on("data", (data) => {
      const lines = `${rest}${data}`.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines.filter((one) => one.trim() !== "")) {
        const event = JSON.parse(line);
        if (event.type !== "result") continue;
        answers += 1;
        failed ||= event.is_error === true;
        if (waiting.length > 0) send();
        else child.stdin.end();
      }
    });
    child.on("close", (exitCode) => {
      const marks = NodeFS.readFileSync(log, "utf8").split("\n").filter(Boolean);
      NodeFS.rmSync(dir, { recursive: true, force: true });
      const isUsable = !failed && isComplete(entry, answers, exitCode);
      resolve(isUsable ? marks.map((mark) => JSON.parse(mark) as Mark) : null);
    });
    if (entry.together === true) while (waiting.length > 1) send();
    send();
  });

const samples = Number(values.samples ?? (sentences === undefined ? 3 : 1));
const jobs = cases.flatMap((entry) => Array.from({ length: samples }, () => entry));
const rows: Array<{ id: string; kind: string; result: string; kept: string }> = [];
await Promise.all(
  Array.from({ length: Number(values.parallel) }, async () => {
    for (let entry = jobs.shift(); entry !== undefined; entry = jobs.shift()) {
      const marks = await ask(entry);
      rows.push({
        id: entry.id,
        kind: entry.kind ?? "sentence",
        result: marks === null ? "no answer" : entry.kind === undefined ? "" : grade(entry, marks),
        kept: marks === null ? "no answer" : covered(marks),
      });
    }
  }),
);

const lines = ["# Off the record eval", ""];
for (const [kind, own] of Map.groupBy(rows, (row) => row.kind)) {
  const count = (kept: string) => own.filter((row) => row.kept === kept).length;
  const right = own.filter(({ result }) => result === "right").length;
  lines.push(
    `- ${kind}: ${own[0]?.result === "" ? "" : `${right} of ${own.length} right, `}kept out for the hour ${count("hour")}, only the message ${count("message")}, nothing ${count("nothing")}, no answer ${count("no answer")}`,
  );
}
const asked = new Set(cases.filter(({ covers }) => covers !== undefined).map(({ id }) => id));
const chosen = rows.filter(({ id }) => asked.has(id));
if (chosen.length > 0) {
  const wanted = new Map(cases.map(({ id, covers }) => [id, covers]));
  const right = chosen.filter(({ id, kept }) => wanted.get(id) === kept).length;
  lines.push(`- hour or message chosen as asked: ${right} of ${chosen.length}`);
}
lines.push("", "| Case | Kept out | Result |", "| --- | --- | --- |");
for (const { id } of cases) {
  const own = rows.filter((row) => row.id === id);
  if (sentences !== undefined && own.every(({ kept }) => kept === "nothing")) continue;
  lines.push(
    `| ${id} | ${own.map(({ kept }) => kept).join(", ")} | ${own.map(({ result }) => result).join(", ")} |`,
  );
}
const summary = `${lines.join("\n")}\n`;
NodeFS.mkdirSync(out, { recursive: true });
NodeFS.writeFileSync(NodePath.join(out, "results.json"), JSON.stringify(rows, null, 2));
NodeFS.writeFileSync(NodePath.join(out, "summary.md"), summary);
process.stdout.write(summary);
