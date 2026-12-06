import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

const GT_TAGS = new Set(["gt", "msg", "part"]);

const isParameterDefault = (node: ESTree.AssignmentPattern): boolean => {
  let current: ESTree.Node = node;
  while (current.parent) {
    const parent: ESTree.Node = current.parent;
    if (
      parent.type === "FunctionDeclaration" ||
      parent.type === "FunctionExpression" ||
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "TSDeclareFunction" ||
      parent.type === "TSEmptyBodyFunctionExpression"
    ) {
      return (parent.params as ReadonlyArray<ESTree.Node>).includes(current);
    }
    if (
      parent.type === "ObjectPattern" ||
      parent.type === "ArrayPattern" ||
      parent.type === "Property" ||
      parent.type === "RestElement" ||
      parent.type === "AssignmentPattern" ||
      parent.type === "TSParameterProperty"
    ) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow gt/msg/part tagged templates in default parameter initializers; `gt generate` does not extract them.",
    },
  },
  create(context) {
    return {
      AssignmentPattern(node) {
        if (!isParameterDefault(node)) return;
        const right = unwrapExpression(node.right);
        if (Option.isNone(right) || right.value.type !== "TaggedTemplateExpression") return;
        const tag = unwrapExpression(right.value.tag);
        if (Option.isNone(tag) || tag.value.type !== "Identifier") return;
        if (!GT_TAGS.has(tag.value.name)) return;

        context.report({
          node: right.value,
          message: `Do not use \`${tag.value.name}\` template literals in default parameter values; \`gt generate\` skips them. Assign the default inside the function body instead.`,
        });
      },
    };
  },
});
