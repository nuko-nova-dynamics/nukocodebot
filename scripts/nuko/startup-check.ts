// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Standalone maintenance tooling.
// Starts the built server against a scratch base dir and exits non-zero unless it reports ready.
// Run `vp run --filter t3 build` first.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { withServer } from "./maintenance.ts";

const repo = NodeFS.realpathSync(NodePath.join(import.meta.dirname, "../.."));
const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nuko-startup-check-"));
try {
  // withServer gives up 45 s after spawning the server and stops it before returning.
  await withServer(repo, home, async () => {});
  console.log("The built server started against a scratch base dir and reported ready.");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  NodeFS.rmSync(home, { recursive: true, force: true });
}
