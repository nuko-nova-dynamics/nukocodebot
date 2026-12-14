import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const FS_SPECIFIERS = new Set(["node:fs", "fs"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow synchronous `node:fs` calls in server observability and telemetry hot paths; they stall the event loop.",
    },
  },
  create(context) {
    const fsNamespaces = new Set<string>();
    const syncImports = new Set<string>();

    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (typeof source !== "string" || !FS_SPECIFIERS.has(source)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportNamespaceSpecifier" ||
            specifier.type === "ImportDefaultSpecifier"
          ) {
            fsNamespaces.add(specifier.local.name);
          } else if (specifier.type === "ImportSpecifier") {
            const imported =
              specifier.imported.type === "Identifier"
                ? specifier.imported.name
                : String(specifier.imported.value);
            if (imported.endsWith("Sync")) {
              syncImports.add(specifier.local.name);
            }
          }
        }
      },
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee)) return;

        if (callee.value.type === "Identifier" && syncImports.has(callee.value.name)) {
          context.report({
            node: callee.value,
            message: `Avoid synchronous filesystem call \`${callee.value.name}\` in server observability/telemetry paths; use async I/O instead.`,
          });
          return;
        }

        if (callee.value.type !== "MemberExpression") return;
        const object = unwrapExpression(callee.value.object);
        const prop = getPropertyName(callee.value.property);
        if (Option.isNone(object) || Option.isNone(prop)) return;
        if (object.value.type !== "Identifier" || !fsNamespaces.has(object.value.name)) return;
        if (!prop.value.endsWith("Sync")) return;

        context.report({
          node: callee.value,
          message: `Avoid synchronous filesystem call \`${object.value.name}.${prop.value}\` in server observability/telemetry paths; use async I/O instead.`,
        });
      },
    };
  },
});
