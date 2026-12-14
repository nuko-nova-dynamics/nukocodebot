import { defineRule } from "@oxlint/plugins";

const SERVICE_BOUNDARY_EXPORTS = new Set(["layer", "make"]);

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow aliasing local service `layer` or `make` imports; import the service module as a namespace instead.",
    },
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (
          typeof source !== "string" ||
          (!source.startsWith("./") && !source.startsWith("../")) ||
          source.includes(".testkit.")
        ) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") continue;
          const importedName =
            specifier.imported.type === "Identifier"
              ? specifier.imported.name
              : String(specifier.imported.value);
          if (!SERVICE_BOUNDARY_EXPORTS.has(importedName)) continue;
          if (specifier.local.name === importedName) continue;

          context.report({
            node: specifier,
            message: `Do not alias "${importedName}" as "${specifier.local.name}". Import the service module as a namespace (e.g. \`import * as Service from "${source}"\`) and reference \`Service.${importedName}\`.`,
          });
        }
      },
    };
  },
});
