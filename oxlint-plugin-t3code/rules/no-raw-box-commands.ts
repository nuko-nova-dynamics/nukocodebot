import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const COMMAND_METHODS = new Set(["ssh", "exec"]);
const INSTABOX_NAME = /instabox/i;
/** A command line that runs the CLI, not prose that mentions it. */
const CLI_COMMAND = /^\s*(?:\S*\/)?instabox\s+(?:ssh|exec)\b/;
/** The CLI as a program to spawn: `instabox`, a path to it, or its `instabox.mjs` wrapper. */
const CLI_PROGRAM = /(?:^|\/)instabox(?:\.mjs)?$/;

const MESSAGE =
  "Run commands on a box through runOnBox (apps/server/src/nuko/boxes/boxShell.ts). It uses a login shell, where the box's GitHub credential and other Secrets are set; a raw `instabox ssh` runs a non-login shell without them, so a private clone fails (Dec 10, 2026).";

/** The last name in `instabox`, `deps.instabox` or `this.instabox`. */
const lastName = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Identifier") return Option.some(expression.name);
    if (expression.type === "MemberExpression") return getPropertyName(expression.property);
    return Option.none();
  });

const stringValue = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal" && typeof expression.value === "string")
      return Option.some(expression.value);
    if (expression.type === "TemplateLiteral")
      return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
    return Option.none();
  });

/** `["ssh", ...]` or `["exec", ...]`: the CLI's arguments for a command on a box. */
const runsOnBox = (node: unknown) =>
  Option.match(unwrapExpression(node), {
    onNone: () => false,
    onSome: (expression) =>
      expression.type === "ArrayExpression" &&
      Option.match(stringValue(expression.elements[0]), {
        onNone: () => false,
        onSome: (first) => COMMAND_METHODS.has(first),
      }),
  });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow running a command on an instabox box outside runOnBox, which gives it a login shell with the box's credentials.",
    },
  },
  create(context) {
    // Names bound to the client, such as `const client = deps.instabox`.
    const aliases = new Set<string>();
    const namesInstabox = (node: unknown) =>
      Option.match(lastName(node), {
        onNone: () => false,
        onSome: (name) => INSTABOX_NAME.test(name) || aliases.has(name),
      });
    return {
      VariableDeclarator(node) {
        if (node.id.type === "Identifier" && node.init !== null && namesInstabox(node.init))
          aliases.add(node.id.name);
      },
      AssignmentExpression(node) {
        if (node.left.type === "Identifier" && namesInstabox(node.right))
          aliases.add(node.left.name);
      },
      CallExpression(node) {
        // execFile("instabox", ["ssh", box, "--", command]) and the like.
        const spawnsCli = node.arguments.some((argument) =>
          Option.match(stringValue(argument), {
            onNone: () => false,
            onSome: (value) => CLI_PROGRAM.test(value),
          }),
        );
        if (spawnsCli && node.arguments.some(runsOnBox)) {
          context.report({ node, message: MESSAGE });
          return;
        }
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return;
        const method = getPropertyName(callee.value.property);
        if (Option.isNone(method) || !COMMAND_METHODS.has(method.value)) return;
        if (namesInstabox(callee.value.object)) context.report({ node, message: MESSAGE });
      },
      ObjectPattern(node) {
        if (node.parent.type !== "VariableDeclarator" || !namesInstabox(node.parent.init)) return;
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          const name = getPropertyName(property.key);
          if (Option.isSome(name) && COMMAND_METHODS.has(name.value))
            context.report({ node: property, message: MESSAGE });
        }
      },
      Literal(node) {
        if (typeof node.value === "string" && CLI_COMMAND.test(node.value))
          context.report({ node, message: MESSAGE });
      },
      TemplateLiteral(node) {
        const first = node.quasis[0];
        if (first !== undefined && CLI_COMMAND.test(first.value.cooked ?? first.value.raw))
          context.report({ node, message: MESSAGE });
      },
    };
  },
});
