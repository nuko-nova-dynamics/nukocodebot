import { defineRule } from "@oxlint/plugins";

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow passing className overrides to ComposerBanner.Icon outside ComposerBanner infrastructure.",
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== "JSXMemberExpression") return;
        if (
          node.name.object.type !== "JSXIdentifier" ||
          node.name.object.name !== "ComposerBanner" ||
          node.name.property.name !== "Icon"
        ) {
          return;
        }
        const classAttr = node.attributes.find(
          (attr) =>
            attr.type === "JSXAttribute" &&
            attr.name.type === "JSXIdentifier" &&
            attr.name.name === "className",
        );
        if (!classAttr) return;

        context.report({
          node: classAttr,
          message:
            "Do not override ComposerBanner.Icon styles with className; rely on ComposerBanner's built-in slot sizing.",
        });
      },
    };
  },
});
