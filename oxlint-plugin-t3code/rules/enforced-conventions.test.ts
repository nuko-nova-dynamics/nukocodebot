import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const serviceAlias = createOxlintRuleHarness("t3code/no-service-layer-alias");
const trivialLayer = createOxlintRuleHarness("t3code/no-trivial-layer-effect");
const trivialPredicate = createOxlintRuleHarness("t3code/no-trivial-schema-predicate-wrapper");
const gtReexport = createOxlintRuleHarness("t3code/no-gt-reexport");
const gtDefault = createOxlintRuleHarness("t3code/no-gt-default-param");
const scenarioAgent = createOxlintRuleHarness("t3code/no-agent-act-in-scenarios", {
  filename: "scripts/scenarios/demo.e2e.ts",
});
const syncFs = createOxlintRuleHarness("t3code/no-sync-fs-in-hot-paths");
const bannerIcon = createOxlintRuleHarness("t3code/no-composer-banner-icon-restyle", {
  filename: "Banner.tsx",
});

describe("enforced prose-replacement rules", () => {
  serviceAlias.valid(
    "allows namespace service imports and unaliased imports",
    `
      import * as Foo from "./Foo.ts";
      import { layer } from "./Bar.ts";
      import { make as makeExternal } from "@effect/openapi-generator/JsonSchemaGenerator";
      export { Foo, layer, makeExternal };
    `,
  );
  serviceAlias.invalid(
    "reports aliased local layer import",
    `
      import { layer as fooLayer } from "./Foo.ts";
      export { fooLayer };
    `,
  );

  trivialLayer.valid(
    "allows Layer.succeed, real Layer.effect, and unrelated function-local bindings of the same name",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      const make = Effect.gen(function* () { return 1; });
      export function helper() {
        const make = Effect.succeed({ ok: true });
        return make;
      }
      export const a = Layer.succeed(Tag, 1);
      export const b = Layer.effect(Tag, make);
    `,
  );
  trivialLayer.valid(
    "allows destructured binding with effectful fallback even if RHS is Effect.succeed",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      const { make = Effect.gen(function* () { return 1; }) } = Effect.succeed({}) as { make?: unknown };
      export const layer = Layer.effect(Tag, make);
    `,
  );
  trivialLayer.invalid(
    "reports Layer.effect wrapping Effect.succeed binding even with same-named type",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      type make = number;
      const make = Effect.succeed({ ok: true });
      export const layer = Layer.effect(Tag, make);
    `,
  );
  trivialLayer.invalid(
    "reports outer Effect.succeed binding even when inner scope declares same-named type parameter",
    `
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      const make = Effect.succeed({ ok: true });
      export function build<make>() {
        return Layer.effect(Tag, make);
      }
    `,
  );

  trivialPredicate.valid(
    "allows direct Schema.is export and private helpers",
    `
      import * as Schema from "effect/Schema";
      export const isFoo = Schema.is(Foo);
      function isLocalFoo(value: unknown) {
        return isFoo(value);
      }
      export const ok = isLocalFoo(1);
    `,
  );
  trivialPredicate.invalid(
    "reports forwarding wrapper around Schema.is",
    `
      import * as Schema from "effect/Schema";
      const check = Schema.is(Foo);
      export const isFoo = (value: unknown) => check(value);
    `,
  );

  gtReexport.valid(
    "allows direct gt imports",
    `
      import { msg } from "gt-i18n";
      export const label = msg("Hello");
    `,
  );
  gtReexport.invalid(
    "reports re-exporting from gt-react",
    `
      export { useGT } from "gt-react";
    `,
  );
  gtReexport.invalid(
    "reports local re-export of imported gt binding",
    `
      import { msg } from "gt-i18n";
      export { msg };
    `,
  );

  gtDefault.valid(
    "allows assigning gt default in function body including destructuring",
    `
      export function greet(options: { label?: string }, fallback?: string) {
        const { label = gt\`Details\` } = options;
        const text = fallback ?? gt\`Hello\`;
        return label + text;
      }
    `,
  );
  gtDefault.invalid(
    "reports gt tagged template in default parameter",
    `
      export function greet(label = gt\`Hello\`) {
        return label;
      }
    `,
  );
  gtDefault.invalid(
    "reports gt tagged template in destructured default parameter",
    `
      export function greet({ label = gt\`Hello\` }: { label?: string }) {
        return label;
      }
    `,
  );
  gtDefault.invalid(
    "reports gt tagged template in constructor parameter property",
    `
      export class Greeter {
        constructor(readonly label = gt\`Details\`) {}
      }
    `,
  );

  scenarioAgent.valid(
    "allows deterministic locator calls",
    `
      await page.getByRole("button").click();
    `,
  );
  scenarioAgent.invalid(
    "reports agent.act in scenario",
    `
      await agent.act("click the send button");
    `,
  );

  syncFs.valid(
    "allows async fs calls",
    `
      import * as NodeFS from "node:fs/promises";
      export const write = () => NodeFS.appendFile("/tmp/x", "ok");
    `,
  );
  syncFs.invalid(
    "reports appendFileSync in hot path",
    `
      import * as NodeFS from "node:fs";
      export const write = () => NodeFS.appendFileSync("/tmp/x", "ok");
    `,
  );

  bannerIcon.valid(
    "allows ComposerBanner.Icon without className override",
    `
      export const Banner = () => <ComposerBanner.Icon><AlertIcon /></ComposerBanner.Icon>;
    `,
  );
  bannerIcon.invalid(
    "reports className override on ComposerBanner.Icon",
    `
      export const Banner = () => <ComposerBanner.Icon className="h-5"><AlertIcon /></ComposerBanner.Icon>;
    `,
  );
});
