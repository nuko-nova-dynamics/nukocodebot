import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isIdentifier, unwrapExpression } from "../utils.ts";

const TRIVIAL_EFFECT_CONSTRUCTORS = new Set(["succeed", "sync"]);

const trivialEffectMethod = (node: unknown): Option.Option<string> => {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr) || expr.value.type !== "CallExpression") return Option.none();
  const callee = unwrapExpression(expr.value.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return Option.none();
  if (!isIdentifier(unwrapExpression(callee.value.object), "Effect")) return Option.none();
  const prop = getPropertyName(callee.value.property);
  if (Option.isNone(prop) || !TRIVIAL_EFFECT_CONSTRUCTORS.has(prop.value)) return Option.none();
  return prop;
};

const isLayerEffectCall = (node: ESTree.CallExpression): boolean => {
  const callee = unwrapExpression(node.callee);
  if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return false;
  if (!isIdentifier(unwrapExpression(callee.value.object), "Layer")) return false;
  const prop = getPropertyName(callee.value.property);
  return Option.isSome(prop) && prop.value === "effect";
};

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow wrapping trivial Effect.succeed / Effect.sync values in Layer.effect; use Layer.succeed or Layer.sync instead.",
    },
  },
  create(context) {
    const resolveTrivialBinding = (
      identifier: Extract<ESTree.Node, { type: "Identifier" }>,
    ): Option.Option<string> => {
      let scope = context.sourceCode.getScope(identifier);
      while (true) {
        const variable = scope.set.get(identifier.name);
        if (variable !== undefined) {
          const valueDefs = variable.defs.filter(
            (def) =>
              def.node.type !== "TSTypeAliasDeclaration" &&
              def.node.type !== "TSInterfaceDeclaration" &&
              def.node.type !== "TSTypeParameter" &&
              !(
                def.type === "ImportBinding" &&
                def.parent?.type === "ImportDeclaration" &&
                (def.parent.importKind === "type" ||
                  (def.node.type === "ImportSpecifier" && def.node.importKind === "type"))
              ),
          );
          if (valueDefs.length > 0) {
            if (valueDefs.length !== 1) return Option.none();
            const def = valueDefs[0];
            if (
              def?.type !== "Variable" ||
              def.node.type !== "VariableDeclarator" ||
              def.node.id.type !== "Identifier" ||
              !def.node.init
            ) {
              return Option.none();
            }
            const hasReassignment = variable.references.some(
              (ref) => ref.isWrite() && ref.identifier !== def.name,
            );
            if (hasReassignment) return Option.none();
            return trivialEffectMethod(def.node.init);
          }
        }
        if (scope.upper === null) return Option.none();
        scope = scope.upper;
      }
    };

    return {
      CallExpression(node) {
        if (!isLayerEffectCall(node) || node.arguments.length < 2) return;
        const secondArg = unwrapExpression(node.arguments[1]);
        if (Option.isNone(secondArg)) return;

        const direct = trivialEffectMethod(secondArg.value);
        if (Option.isSome(direct)) {
          context.report({
            node,
            message: `Use Layer.${direct.value} instead of Layer.effect(..., Effect.${direct.value}(...)).`,
          });
          return;
        }

        if (secondArg.value.type === "Identifier") {
          const boundMethod = resolveTrivialBinding(secondArg.value);
          if (Option.isSome(boundMethod)) {
            context.report({
              node,
              message: `Do not pass trivial Effect.${boundMethod.value} binding "${secondArg.value.name}" to Layer.effect; use Layer.${boundMethod.value} directly.`,
            });
          }
        }
      },
    };
  },
});
