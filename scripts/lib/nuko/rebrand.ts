// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone source rewrite command.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import ts from "typescript-legacy";

import { rebrandRules as rules } from "./rebrand.rules.ts";

function replaceNames(text: string): string {
  if (rules.exceptions.literals.some(({ match }) => match.test(text))) return text;
  for (const [pattern, name] of rules.replacements) text = text.replace(pattern, name);
  return text;
}

// GT's tagged templates hold UI copy; other tags (sql, css, dedent) keep their text.
const translationTags = new Set(["gt", "msg", "part", "select"]);

function isTranslationTag(tag: ts.Expression): boolean {
  const name = ts.isCallExpression(tag) ? tag.expression : tag;
  return ts.isIdentifier(name) && translationTags.has(name.text);
}

function isRebrandSource(path: string): boolean {
  return (
    (rules.sourceFiles.some((file) => file === path) ||
      (rules.sourceRoots.some((root) => path.startsWith(root)) && /\.[cm]?[jt]sx?$/.test(path))) &&
    !rules.exceptions.paths.some(({ match }) => match.test(path))
  );
}

export function rebrandSource(path: string, source: string): string {
  if (
    !isRebrandSource(path) ||
    !rules.replacements.some(([pattern]) => source.search(pattern) >= 0)
  ) {
    return source;
  }

  if (path === "apps/web/public/manifest.webmanifest") {
    return source.replace(
      /("(?:name|short_name)"\s*:\s*")([^"]+)(")/g,
      (_, open, name, close) => open + replaceNames(name) + close,
    );
  }

  if (path === "apps/web/index.html") {
    return source.replace(
      /(<title>)([^<]+)(<\/title>)|((?:aria-label|alt)=")([^"]+)(")/g,
      (_match, titleOpen, title, titleClose, attrOpen, attr, attrClose) =>
        titleOpen
          ? titleOpen + replaceNames(title) + titleClose
          : attrOpen + replaceNames(attr) + attrClose,
    );
  }

  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const edits: Array<{ start: number; end: number; text: string }> = [];

  function taggedTemplate(node: ts.Node): ts.TaggedTemplateExpression | undefined {
    let parent = node.parent;
    if (ts.isTemplateSpan(parent)) parent = parent.parent;
    if (ts.isTemplateExpression(parent)) parent = parent.parent;
    return ts.isTaggedTemplateExpression(parent) ? parent : undefined;
  }

  function visit(node: ts.Node): void {
    if (
      ts.isTypeNode(node) ||
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    ) {
      return;
    }
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      const parent = node.parent;
      const tagged = taggedTemplate(node);
      if (
        (tagged && !isTranslationTag(tagged.tag)) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
      ) {
        return;
      }

      const start = ts.isJsxText(node) ? node.getFullStart() : node.getStart(tree);
      const end = node.getEnd();
      const original = source.slice(start, end);
      const from = ts.isJsxText(node) ? 0 : 1;
      const to = ts.isJsxText(node)
        ? original.length
        : original.length - (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? 2 : 1);
      const text = replaceNames(original.slice(from, to));
      if (text !== original.slice(from, to)) {
        edits.push({ start: start + from, end: start + to, text });
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(tree);
  if (edits.length === 0) return source;
  const output: string[] = [];
  let offset = 0;
  for (const edit of edits) {
    output.push(source.slice(offset, edit.start), edit.text);
    offset = edit.end;
  }
  return output.join("") + source.slice(offset);
}

function rewriteRepository(root: string, check: boolean): string[] {
  const paths = NodeChildProcess.execFileSync(
    "git",
    [
      "ls-files",
      "--cached",
      "--deduplicate",
      "-z",
      "--",
      ...rules.sourceRoots,
      ...rules.sourceFiles,
    ],
    { cwd: root, encoding: "utf8" },
  ).split("\0");
  const changed: string[] = [];
  for (const path of paths) {
    if (!isRebrandSource(path)) continue;
    const file = NodePath.join(root, path);
    if (!NodeFS.existsSync(file)) continue;
    const source = NodeFS.readFileSync(file, "utf8");
    const result = rebrandSource(path, source);
    if (source === result) continue;
    changed.push(path);
    if (!check) NodeFS.writeFileSync(file, result);
  }
  return changed;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const check = args[0] === "--check";
  if (args.length > Number(check)) {
    console.error("Usage: vp run nuko:rebrand [--check]");
    process.exitCode = 2;
  } else {
    const files = rewriteRepository(NodePath.resolve(import.meta.dirname, "../../.."), check);
    if (check && files.length > 0) {
      console.error(
        "Run vp run nuko:rebrand and regenerate the catalogs. Source files with upstream names:",
      );
      console.error(files.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(
        check ? "Nuko branding is up to date." : `Rebranded ${files.length} source files.`,
      );
    }
  }
}
