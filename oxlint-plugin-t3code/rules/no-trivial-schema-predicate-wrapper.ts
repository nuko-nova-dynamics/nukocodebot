import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const isSchemaIsCall = (node: unknown): boolean => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr) || expr.value.type !== "CallExpression") return false;
  const callee = unwrapExpression(expr.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  if (!isIdentifier(unwrapExpression(callee.value.object), "Schema")) return false;
  const prop = getPropertyName(callee.value.property);
  return Option.isSome(prop) && prop.value === "is";
};

const getSingleReturnedExpression = (body: ESTree.Node): Option.Option<ESTree.Node> => {
  if (body.type !== "BlockStatement") return unwrapExpression(body);
  if (body.body.length !== 1) return Option.none();
  const stmt = body.body[0];
  if (stmt?.type !== "ReturnStatement" || !stmt.argument) return Option.none();
  return unwrapExpression(stmt.argument);
};

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow wrapping Schema.is(Schema) in a single-argument forwarding function; export `Schema.is(Schema)` directly.",
    },
  },
  create(context) {
    const schemaPredicates = new Set<string>();

    const isExported = (node: ESTree.Node): boolean => {
      let cur = node.parent;
      while (cur) {
        if (cur.type === "ExportNamedDeclaration" || cur.type === "ExportDefaultDeclaration") {
          return true;
        }
        if (
          cur.type === "BlockStatement" ||
          cur.type === "Program" ||
          cur.type === "FunctionDeclaration" ||
          cur.type === "ArrowFunctionExpression"
        ) {
          return false;
        }
        cur = cur.parent;
      }
      return false;
    };

    const checkForwarder = (
      node: ESTree.Node,
      params: ReadonlyArray<ESTree.ParamPattern>,
      body: ESTree.Node,
    ) => {
      if (!isExported(node)) return;
      if (params.length !== 1) return;
      const param = params[0];
      if (!param || param.type !== "Identifier") return;

      const returned = getSingleReturnedExpression(body);
      if (Option.isNone(returned) || returned.value.type !== "CallExpression") return;
      if (returned.value.arguments.length !== 1) return;
      const arg = unwrapExpression(returned.value.arguments[0]);
      if (!isIdentifier(arg, param.name)) return;

      const callee = unwrapExpression(returned.value.callee);
      if (Option.isNone(callee)) return;

      if (isSchemaIsCall(callee.value)) {
        context.report({
          node,
          message:
            "Export `Schema.is(Target)` directly instead of wrapping it in a forwarding function.",
        });
        return;
      }

      if (callee.value.type === "Identifier" && schemaPredicates.has(callee.value.name)) {
        context.report({
          node,
          message: `Export "${callee.value.name}" (or \`Schema.is(...)\`) directly instead of wrapping it in a forwarding function.`,
        });
      }
    };

    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init && isSchemaIsCall(node.init)) {
          schemaPredicates.add(node.id.name);
        }
      },
      ArrowFunctionExpression(node) {
        checkForwarder(node, node.params, node.body);
      },
      FunctionDeclaration(node) {
        if (node.body) checkForwarder(node, node.params, node.body);
      },
    };
  },
});
