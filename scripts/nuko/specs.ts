// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch -- Standalone model-checking tooling.
// Model-checks the TLA+ specs in docs/nuko/specs with TLC (docs/nuko/specs/README.md):
//
//   vp run nuko:specs [Name ...]
//
// Each `<Spec><Variant>.cfg` names its spec by the longest `<Spec>.tla` its name starts with, and
// says on its first line what TLC must find: `\* expect: ok`, `\* expect: violation <Invariant>`,
// or `\* expect: violation temporal` for a PROPERTY (TLC does not name it). A config that keeps a
// bug in the model shows the model catches it. Fails when any result differs. Needs Java 11 or
// later (JAVA_HOME, or java on PATH); TLC is downloaded once, checked against its SHA-256, and kept
// in ~/.cache/nuko/tla (or TLA2TOOLS_JAR names a copy with the same checksum).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const TLC_VERSION = "1.7.4";
const TLC_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLC_VERSION}/tla2tools.jar`;
const TLC_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const specs = NodePath.join(import.meta.dirname, "../../docs/nuko/specs");

const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const tlcJar = async () => {
  const given = process.env.TLA2TOOLS_JAR;
  if (given !== undefined) {
    const sum = sha256(NodeFS.readFileSync(given));
    if (sum !== TLC_SHA256)
      throw new Error(`${given} has SHA-256 ${sum}, not TLC ${TLC_VERSION}'s`);
    return given;
  }
  const cache = NodePath.join(NodeOS.homedir(), ".cache", "nuko", "tla");
  const jar = NodePath.join(cache, `tla2tools-${TLC_VERSION}.jar`);
  if (NodeFS.existsSync(jar)) return jar;
  NodeFS.mkdirSync(cache, { recursive: true });
  const response = await fetch(TLC_URL);
  if (!response.ok)
    throw new Error(`Could not download TLC ${TLC_VERSION}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sum = sha256(bytes);
  if (sum !== TLC_SHA256) throw new Error(`TLC ${TLC_VERSION} downloaded with SHA-256 ${sum}`);
  NodeFS.writeFileSync(`${jar}.part`, bytes);
  NodeFS.renameSync(`${jar}.part`, jar);
  return jar;
};

const java =
  process.env.JAVA_HOME === undefined
    ? "java"
    : NodePath.join(process.env.JAVA_HOME, "bin", "java");

/** What TLC found: "ok", "violation <Invariant>", "violation temporal", or its error. */
const resultOf = (output: string) => {
  if (/Model checking completed\. No error has been found\./.test(output)) return "ok";
  const invariant = /Invariant (\w+) is violated/.exec(output);
  if (invariant !== null) return `violation ${invariant[1]}`;
  if (/Temporal properties were violated/.test(output)) return "violation temporal";
  const errors = output.split("\n").filter((line) => /error/i.test(line));
  return `error: ${errors.slice(0, 3).join(" | ") || "no result"}`;
};

const only = process.argv.slice(2);
const files = NodeFS.readdirSync(specs);
const modules = files.filter((file) => file.endsWith(".tla")).map((file) => file.slice(0, -4));
const configs = files
  .filter((file) => file.endsWith(".cfg"))
  .map((file) => file.slice(0, -4))
  .filter((name) => only.length === 0 || only.some((prefix) => name.startsWith(prefix)))
  .toSorted();
if (configs.length === 0) throw new Error(`No docs/nuko/specs/*.cfg matched ${only.join(", ")}`);

const jar = await tlcJar();
let failed = 0;
for (const config of configs) {
  const module = modules
    .filter((name) => config.startsWith(name))
    .toSorted((a, b) => b.length - a.length)[0];
  const text = NodeFS.readFileSync(NodePath.join(specs, `${config}.cfg`), "utf8");
  const expected = /^\\\* expect: (.+)$/m.exec(text)?.[1]?.trim();
  if (module === undefined || expected === undefined) {
    console.log(`✗ ${config}: needs a matching .tla and a first line \\* expect: ...`);
    failed++;
    continue;
  }
  const meta = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-tlc-"));
  const run = NodeChildProcess.spawnSync(
    java,
    [
      "-XX:+UseParallelGC",
      "-cp",
      jar,
      "tlc2.TLC",
      "-config",
      `${config}.cfg`,
      "-workers",
      "auto",
      "-metadir",
      meta,
      "-cleanup",
      `${module}.tla`,
    ],
    { cwd: specs, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  NodeFS.rmSync(meta, { recursive: true, force: true });
  if (run.error !== undefined)
    throw new Error(`Could not run ${java}: ${run.error.message}. TLC needs Java 11 or later.`);
  const output = `${run.stdout}\n${run.stderr}`;
  const found = resultOf(output);
  // TLC's last count: the whole graph, or how far it got before a violation.
  const states = [...output.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1];
  if (found === expected) {
    console.log(
      `✓ ${config}: ${found}${states === undefined ? "" : ` (${states} distinct states)`}`,
    );
  } else {
    console.log(`✗ ${config}: expected ${expected}, TLC found ${found}\n${run.stdout}`);
    failed++;
  }
}
if (failed > 0) process.exitCode = 1;
