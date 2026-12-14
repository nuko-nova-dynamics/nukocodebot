import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-box-commands", {
  filename: "apps/server/src/nuko/boxes/controller.ts",
});

describe("t3code/no-raw-box-commands", () => {
  rule.valid(
    "allows commands through runOnBox and the client's other operations",
    `
      import { runOnBox } from "./boxShell.ts";
      export const clone = (instabox, id) => runOnBox(instabox, id, "git clone --quiet -- url dir");
      export const other = (instabox, id) => [instabox.get(id), instabox.remove(id), instabox.list({})];
      export const unrelated = (child) => child.exec("ls");
      export const help = "Run instabox ssh <box> to look around; Nuko never does.";
      export const spawnOther = (execFile) => execFile("git", ["exec", "status"]);
    `,
  );

  rule.invalid(
    "reports instabox.ssh through an alias of the client",
    `
      export const run = (deps, id) => {
        const client = deps.instabox;
        return client.ssh(id, "git clone --quiet -- url dir");
      };
    `,
  );

  rule.invalid(
    "reports spawning the CLI with ssh arguments",
    `
      export const run = (execFile, id) => execFile("instabox", ["ssh", id, "--", "git pull"]);
    `,
  );

  rule.invalid(
    "reports a git clone over a raw instabox.ssh call",
    `
      export const clone = (instabox, id) =>
        instabox.ssh(id, "git clone --quiet -- https://github.com/acme/app.git app");
    `,
    (output) => {
      assert.match(output, /runOnBox/);
    },
  );

  rule.invalid(
    "reports instabox.ssh reached through a dependency object",
    `
      export const run = (deps, id) => deps.instabox.ssh(id, "cat ~/.nuko/worker-boot.json");
    `,
  );

  rule.invalid(
    "reports instabox.exec",
    `
      export const run = (instabox, id) => instabox.exec(id, "git fetch");
    `,
  );

  rule.invalid(
    "reports ssh taken out of the client",
    `
      export const run = (instabox, id) => {
        const { ssh } = instabox;
        return ssh(id, "git pull");
      };
    `,
  );

  rule.invalid(
    "reports shelling out to the instabox CLI",
    `
      export const command = (box) => \`instabox ssh \${box} -- git clone url\`;
    `,
  );

  rule.invalid(
    "reports an instabox exec command line",
    `
      export const command = "instabox exec box -- git status";
    `,
  );
});
