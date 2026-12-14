import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { unwrapExpression } from "../utils.ts";

const GT_PACKAGES = new Set(["gt-react", "gt-react-native", "gt-i18n"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow re-exporting from gt-react, gt-react-native, or gt-i18n; `gt generate` skips strings imported through re-exports.",
    },
  },
  create(context) {
    const resolveGtImportSource = (
      identifier: Extract<ESTree.Node, { type: "Identifier" }>,
    ): Option.Option<string> => {
      let scope = context.sourceCode.getScope(identifier);
      while (true) {
        const variable = scope.set.get(identifier.name);
        if (variable !== undefined) {
          for (const def of variable.defs) {
            if (def.type !== "ImportBinding" || def.parent?.type !== "ImportDeclaration") continue;
            if (def.parent.importKind === "type") continue;
            if (def.node.type === "ImportSpecifier" && def.node.importKind === "type") continue;
            const source = def.parent.source.value;
            if (typeof source === "string" && GT_PACKAGES.has(source)) {
              return Option.some(source);
            }
          }
          return Option.none();
        }
        if (scope.upper === null) return Option.none();
        scope = scope.upper;
      }
    };

    const reportReexport = (node: ESTree.Node, source: string) => {
      context.report({
        node,
        message: `Do not re-export from "${source}"; \`gt generate\` misses strings imported through re-exports.`,
      });
    };

    return {
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type") return;
        const source = node.source?.value;
        if (typeof source === "string" && GT_PACKAGES.has(source)) {
          reportReexport(node, source);
          return;
        }
        if (node.source) return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind === "type") continue;
          if (specifier.local.type !== "Identifier") continue;
          const gtSource = resolveGtImportSource(specifier.local);
          if (Option.isSome(gtSource)) {
            reportReexport(specifier, gtSource.value);
          }
        }
      },
      ExportDefaultDeclaration(node) {
        const decl = unwrapExpression(node.declaration);
        if (Option.isNone(decl) || decl.value.type !== "Identifier") return;
        const gtSource = resolveGtImportSource(decl.value);
        if (Option.isSome(gtSource)) {
          reportReexport(node, gtSource.value);
        }
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === "type") return;
        const source = node.source.value;
        if (typeof source === "string" && GT_PACKAGES.has(source)) {
          reportReexport(node, source);
        }
      },
    };
  },
});
