// oxlint-disable effecttsgo/node-builtin-import -- Runs the repository check through its CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

import { rebrandSource } from "./rebrand.ts";

it("rewrites new UI copy and preserves upstream references and identifiers", () => {
  const path = "apps/web/src/components/NewPanel.tsx";
  const source = [
    "// T3 Code is the upstream project.",
    'import upstream from "T3 Code";',
    'const examples = ["official T3 Code", "https://app.t3.codes", "@t3tools/shared", "t3", "t3-thread://v1/example", "t3_create_thread"];',
    'const registry = { "T3 Code": upstream };',
    "const title = `T3 Code connects to ${server} through T3 Connect.`;",
    "const copy = [gt`T3 Code opens ${{ server }} in T3 Connect.`, gt({ context: 'noun' })`T3 Code`, msg`Restart T3 Code`];",
    "const query = sql`SELECT 'T3 Code' WHERE ${id} = 'T3 Code'`;",
    'const panel = <h1 title="Open T3 Code">Welcome to T3',
    "Code</h1>;",
  ].join("\n");
  const result = rebrandSource(path, source);

  expect(result).toBe(
    source
      .replace("T3 Code connects to", "Nuko connects to")
      .replace("through T3 Connect", "through Nuko Connect")
      .replace("gt`T3 Code opens", "gt`Nuko opens")
      .replace("in T3 Connect.`", "in Nuko Connect.`")
      .replace("`T3 Code`, msg`Restart T3 Code`", "`Nuko`, msg`Restart Nuko`")
      .replace("Open T3 Code", "Open Nuko")
      .replace("Welcome to T3\nCode", "Welcome to Nuko"),
  );
  expect(rebrandSource(path, result)).toBe(result);
  expect(rebrandSource("apps/web/src/hostedPairing.ts", source)).toBe(source);
});

it("finds no unapplied product-name rewrites in the repository", () => {
  const cli = NodeURL.fileURLToPath(new URL("./rebrand.ts", import.meta.url));
  const result = NodeChildProcess.spawnSync(process.execPath, [cli, "--check"], {
    encoding: "utf8",
  });

  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
