import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

// See docs/nuko/regression-suite.md for the conventions this rule enforces.
const REGRESSION_FILE_PATTERN = /\.regression\.test\.[cm]?[jt]sx?$/u;
const TAG_SOURCE = String.raw`#\d+|[0-9a-f]{7,40}`;
const TITLE_TAG = new RegExp(String.raw`^(${TAG_SOURCE})(?![0-9A-Za-z])`, "u");
const REGRESSION_COMMENT = new RegExp(
  String.raw`^\s*Regression for (${TAG_SOURCE})(?![0-9A-Za-z])(?::\s*https?://\S+)?\s*$`,
  "u",
);
const KNOWN_FAILURE_COMMENT = new RegExp(
  String.raw`^\s*Known failure:.*?originally fixed by (${TAG_SOURCE})(?![0-9A-Za-z])(?:\s+https?://\S+)?\s*$`,
  "u",
);
const KNOWN_FAILURE_TITLE = /known failure/iu;
const ASSERTION = /^(?:expect|assert)\w*$/u;

const TEST_FUNCTIONS = new Set(["it", "test"]);
const GROUP_FUNCTIONS = new Set(["describe", "suite"]);
const BANNED_MODIFIERS = new Set(["only", "runIf", "skip", "skipIf", "todo"]);
const BANNED_FUNCTIONS = new Set(["fdescribe", "fit", "xdescribe", "xit", "xtest"]);

const BANNED_MESSAGE =
  'Regression tests always run: `.skip`, `.only`, `.todo`, `skipIf`/`runIf`, `xit`, `xdescribe` and `fit` are banned in *.regression.test.ts. For a test that fails on main, use `it.fails("#563 known failure: ...")`.';
const TITLE_MESSAGE =
  'A regression test title starts with the fix PR number or commit SHA, such as "#563 keeps ...".';
const COMMENT_MESSAGE =
  "Put `// Regression for #563` (this test's tag, optionally followed by `: <link>`) directly above the test or its describe.";
const KNOWN_FAILURE_COMMENT_MESSAGE =
  "Put `// Known failure: regressed on main; originally fixed by #563` (this test's tag) directly above the it.fails test or its describe.";
const NEEDS_FAILS_MESSAGE =
  'A regression test whose title says "known failure" must be registered with `it.fails`.';
const NEEDS_KNOWN_FAILURE_MESSAGE =
  '`it.fails` in a regression file needs "known failure" in its title.';
const EMPTY_MESSAGE = "This regression test has an empty body.";
const NO_ASSERTION_MESSAGE = "This regression test never calls expect or assert.";

interface Chain {
  readonly root: string;
  readonly properties: ReadonlyArray<string>;
}

// Walks `it.effect.fails` / `it.each(cases)` / `it.layer(L)` down to the identifier that
// registers the test, collecting the property names on the way.
const chainOf = (node: unknown): Option.Option<Chain> => {
  const properties: Array<string> = [];
  let current = unwrapExpression(node);
  while (Option.isSome(current)) {
    const value = current.value;
    if (value.type === "Identifier") return Option.some({ root: value.name, properties });
    if (value.type === "MemberExpression") {
      Option.map(getPropertyName(value.property), (name) => properties.unshift(name));
      current = unwrapExpression(value.object);
    } else if (value.type === "CallExpression") {
      current = unwrapExpression(value.callee);
    } else {
      return Option.none();
    }
  }
  return Option.none();
};

const isGroupChain = (chain: Chain) =>
  GROUP_FUNCTIONS.has(chain.root) ||
  (TEST_FUNCTIONS.has(chain.root) && chain.properties.includes("layer"));

const titleOf = (node: unknown): Option.Option<string> =>
  Option.flatMap(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal" && typeof expression.value === "string") {
      return Option.some(expression.value);
    }
    if (expression.type === "TemplateLiteral") {
      return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
    }
    return Option.none();
  });

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

const isFunction = (node: unknown): node is FunctionNode =>
  typeof node === "object" &&
  node !== null &&
  "type" in node &&
  (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression");

const isEmptyBlock = (node: ESTree.Node | null | undefined) =>
  node?.type === "BlockStatement" && node.body.length === 0;

// `() => {}`, `() => Effect.void`, `() => undefined`, `() => Effect.gen(function* () {})`.
const isEmptyBody = (fn: FunctionNode): boolean => {
  if (isEmptyBlock(fn.body)) return true;
  const body = unwrapExpression(fn.body);
  if (Option.isNone(body)) return false;
  const value = body.value;
  if (value.type === "Identifier") return value.name === "undefined";
  if (value.type === "MemberExpression") {
    return Option.exists(getPropertyName(value.property), (name) => name === "void");
  }
  if (value.type === "CallExpression" && value.arguments.length === 1) {
    const [inner] = value.arguments;
    return isFunction(inner) && isEmptyBlock(inner.body);
  }
  return false;
};

// The name a call goes through: `expect` in `expect(x).toBe(y)`, `assert` in `assert.equal(...)`.
const calleeRoot = (callee: unknown): string | undefined => {
  let current = callee as { type?: string; name?: string; object?: unknown; callee?: unknown };
  while (current) {
    if (current.type === "Identifier") return current.name;
    if (current.type === "MemberExpression") current = current.object as typeof current;
    else if (current.type === "CallExpression") current = current.callee as typeof current;
    else return undefined;
  }
  return undefined;
};

// Walks the syntax tree, not the source text, so an assertion left in a comment does not count.
const callsAssertion = (node: unknown): boolean => {
  if (typeof node !== "object" || node === null) return false;
  if (Array.isArray(node)) return node.some(callsAssertion);
  const record = node as Record<string, unknown>;
  if (record.type === "CallExpression") {
    const root = calleeRoot(record.callee);
    if (root !== undefined && ASSERTION.test(root)) return true;
  }
  return Object.entries(record).some(
    ([key, value]) => key !== "parent" && typeof value === "object" && callsAssertion(value),
  );
};

const enclosingStatement = (node: ESTree.Node): ESTree.Node => {
  let current: ESTree.Node = node;
  while (current.parent && !/(?:Statement|Declaration)$/u.test(current.type)) {
    current = current.parent;
  }
  return current;
};

const sameTag = (left: string, right: string) => {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b) return true;
  return !a.startsWith("#") && !b.startsWith("#") && (a.startsWith(b) || b.startsWith(a));
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep Nuko regression tests running and traceable: tagged titles, a link comment, no skips, a real assertion, and it.fails only for known failures.",
    },
  },
  create(context) {
    if (!REGRESSION_FILE_PATTERN.test(context.filename)) return {};
    const { sourceCode } = context;

    // The comments directly above the test's statement and above each enclosing describe.
    const commentsAbove = (node: ESTree.Node): Array<string> => {
      const comments = sourceCode.getCommentsBefore(enclosingStatement(node)).map((c) => c.value);
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (parent.type !== "CallExpression") continue;
        if (!Option.exists(chainOf(parent.callee), isGroupChain)) continue;
        comments.push(
          ...sourceCode.getCommentsBefore(enclosingStatement(parent)).map((c) => c.value),
        );
      }
      return comments;
    };

    const hasTagComment = (node: ESTree.Node, pattern: RegExp, tag: string) =>
      commentsAbove(node).some((comment) =>
        comment.split("\n").some((line) => {
          const match = pattern.exec(line);
          return match?.[1] !== undefined && sameTag(match[1], tag);
        }),
      );

    return {
      CallExpression(node) {
        const chain = chainOf(node.callee);
        if (Option.isNone(chain)) return;
        const { root, properties } = chain.value;

        if (node.callee.type === "Identifier" && BANNED_FUNCTIONS.has(root)) {
          context.report({ node, message: BANNED_MESSAGE });
          return;
        }
        if (!TEST_FUNCTIONS.has(root) || isGroupChain(chain.value)) return;
        // `it.each(cases)` and `it.layer(L)` return the registering function; only the call
        // that takes the title and body registers a test.
        const fn = node.arguments.findLast((argument) => isFunction(argument));
        const title = titleOf(node.arguments[0]);
        if (Option.isNone(title) && !isFunction(node.arguments.at(-1))) return;

        const titleText = Option.getOrElse(title, () => "");
        const tag = TITLE_TAG.exec(titleText)?.[1];
        if (!tag) context.report({ node, message: TITLE_MESSAGE });

        const fails = properties.includes("fails");
        const knownFailure = KNOWN_FAILURE_TITLE.test(titleText);
        if (knownFailure && !fails) context.report({ node, message: NEEDS_FAILS_MESSAGE });
        if (fails && !knownFailure) context.report({ node, message: NEEDS_KNOWN_FAILURE_MESSAGE });

        if (tag) {
          const [pattern, message] = fails
            ? [KNOWN_FAILURE_COMMENT, KNOWN_FAILURE_COMMENT_MESSAGE]
            : [REGRESSION_COMMENT, COMMENT_MESSAGE];
          if (!hasTagComment(node, pattern, tag)) context.report({ node, message });
        }

        if (!fn || isEmptyBody(fn)) {
          context.report({ node, message: EMPTY_MESSAGE });
        } else if (!callsAssertion(fn.body)) {
          context.report({ node, message: NO_ASSERTION_MESSAGE });
        }
      },
      MemberExpression(node) {
        if (!Option.exists(getPropertyName(node.property), (name) => BANNED_MODIFIERS.has(name))) {
          return;
        }
        const chain = chainOf(node.object);
        if (Option.isNone(chain)) return;
        if (!TEST_FUNCTIONS.has(chain.value.root) && !GROUP_FUNCTIONS.has(chain.value.root)) return;
        context.report({ node, message: BANNED_MESSAGE });
      },
    };
  },
});
