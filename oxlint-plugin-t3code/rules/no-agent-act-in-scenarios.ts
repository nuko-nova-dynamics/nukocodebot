import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const BANNED_METHODS = new Set(["act", "assert"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `agent.act` and `agent.assert` in scenario e2e tests; drive the UI with deterministic locators.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return;
        if (!isIdentifier(unwrapExpression(callee.value.object), "agent")) return;
        const prop = getPropertyName(callee.value.property);
        if (Option.isNone(prop) || !BANNED_METHODS.has(prop.value)) return;

        context.report({
          node: node.callee,
          message: `Do not call \`agent.${prop.value}(...)\` in scenario tests; use deterministic Playwright locators instead.`,
        });
      },
    };
  },
});
