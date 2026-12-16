// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Standalone maintenance tooling.
import * as NodeUtil from "node:util";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { git, migrationFile, migrations, renamedMigration, run, toolchain } from "./maintenance.ts";

export function ancestor(cwd: string, before: string, after: string) {
  const result = run(cwd, "git", ["merge-base", "--is-ancestor", before, after]);
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error("Could not compare Git history.");
}

export function unstaged(cwd: string) {
  return git(cwd, "diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean);
}

class Overlap extends Error {}

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function mergeValue(base: unknown, ours: unknown, theirs: unknown): unknown {
  if (NodeUtil.isDeepStrictEqual(ours, theirs) || NodeUtil.isDeepStrictEqual(base, ours))
    return theirs;
  if (NodeUtil.isDeepStrictEqual(base, theirs)) return ours;
  if (record(ours) && record(theirs) && (record(base) || base === undefined)) {
    return Object.fromEntries(
      [...new Set([...Object.keys(theirs), ...Object.keys(ours)])]
        .map((key) => [
          key,
          mergeValue(record(base) ? base[key] : undefined, ours[key], theirs[key]),
        ])
        .filter(([, value]) => value !== undefined),
    );
  }
  throw new Overlap();
}

/**
 * Merges a GT catalog by key, keeping each entry whole. Keys hash the English text, so the only
 * overlap is one translation both sides changed: Nuko's rebranded copy of upstream's wins, and
 * otherwise upstream's. A key one side deleted and the other changed is kept; verify's
 * `i18n:generate` drops every key the merged source no longer has and adds the new ones.
 */
export function mergeCatalog(
  base: Record<string, unknown> | undefined,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
) {
  // JSX entries hold their text in nested strings, so rebrand the whole entry.
  const rebranded = (entry: unknown) =>
    JSON.parse(
      JSON.stringify(entry).replaceAll("T3 Code", "Nuko").replaceAll("T3 Connect", "Nuko Connect"),
    );
  return Object.fromEntries(
    [...new Set([...Object.keys(theirs), ...Object.keys(ours)])].flatMap((key) => {
      const [was, mine, upstream] = [base?.[key], ours[key], theirs[key]];
      if (mine === undefined && upstream === undefined) return [];
      if (upstream === undefined) return NodeUtil.isDeepStrictEqual(was, mine) ? [] : [[key, mine]];
      if (mine === undefined)
        return NodeUtil.isDeepStrictEqual(was, upstream) ? [] : [[key, upstream]];
      if (NodeUtil.isDeepStrictEqual(was, upstream)) return [[key, mine]];
      if (NodeUtil.isDeepStrictEqual(rebranded(upstream), mine)) return [[key, mine]];
      return [[key, upstream]];
    }),
  );
}

function stages(cwd: string, file: string) {
  return [1, 2, 3].map((stage) => {
    const result = run(cwd, "git", ["show", `:${stage}:${file}`]);
    return result.status === 0 ? result.stdout : undefined;
  });
}

export function verifyMigrations(cwd: string, parents: string[]) {
  const manifest = (text: string) => new Map(migrations(text));
  const merged = manifest(NodeFS.readFileSync(NodePath.join(cwd, migrationFile), "utf8"));
  for (const parent of parents) {
    const prior = manifest(git(cwd, "show", `${parent}:${migrationFile}`));
    for (const [id, name] of prior) {
      // Upstream took Nuko's 127 and 128; the merge keeps upstream's at those two ids only.
      if (merged.get(id) !== name && !renamedMigration(id, name, merged.get(id)))
        throw new Error(`Migration ${id} disagrees with a merge parent.`);
    }
  }
}

function preserveThreadLinkOrigins(cwd: string, note: (text: string) => void) {
  const file = "packages/shared/src/threadLinks.ts";
  const path = NodePath.join(cwd, file);
  if (!NodeFS.existsSync(path) || unstaged(cwd).includes(file)) return;
  const source = NodeFS.readFileSync(path, "utf8");
  if (!/^const HOSTED_PREFIXES = /m.test(source) || /^const HOSTED_PREFIX = /m.test(source)) return;
  // P4 replaced this constant with a list before upstream added a new reader of it.
  const reconciled = source.replace(
    "if (decoded.startsWith(HOSTED_PREFIX)) return decoded;",
    "if (HOSTED_PREFIXES.some((prefix) => decoded.startsWith(prefix))) return decoded;",
  );
  if (reconciled === source) return;
  NodeFS.writeFileSync(path, reconciled);
  git(cwd, "add", "--", file);
  note("Preserved Nuko and legacy hosted thread links in the merged Markdown parser.");
}

const ownedBotPaths = [
  "apps/server/src/bots/",
  "apps/server/src/mcp/toolkits/bot/",
  "apps/web/src/components/bot/",
  "apps/web/src/components/chat/NewBotDialog.tsx",
  "apps/web/src/components/sidebar/SidebarBotBlock.tsx",
  "apps/web/src/components/sidebar/SidebarWorkersBlock.tsx",
  "apps/web/src/hooks/useThreadGroupingActions.ts",
  "apps/web/src/state/botFiles.ts",
  "apps/mobile/src/features/bots/",
  "apps/mobile/src/state/botFiles.ts",
  "packages/client-runtime/src/state/botAvatar.ts",
  "packages/client-runtime/src/state/botFiles.ts",
  "packages/client-runtime/src/state/botFiles.test.ts",
  "packages/client-runtime/src/state/threadGrouping.ts",
  "packages/client-runtime/src/state/threadGrouping.test.ts",
  "packages/contracts/src/bots.ts",
  "docs/internals/bots.md",
  "docs/user/bots.md",
  "evals/mcp-tool-use/cases/bots.ndjson",
];

export const isNukoOwnedBotPath = (file: string) =>
  ownedBotPaths.some((path) => (path.endsWith("/") ? file.startsWith(path) : file === path));

const splitNul = (output: string) => output.split("\0").filter(Boolean);

export function dropDeletedUpstreamDocs(cwd: string, main: string) {
  const listing = (commit: string) =>
    new Set(splitNul(git(cwd, "ls-tree", "-r", "--name-only", "-z", commit, "docs/internals/")));
  const tracked = listing("HEAD");
  const atBase = listing(git(cwd, "merge-base", "HEAD", main).trim());
  const deletedHere = (file: string) => atBase.has(file) && !tracked.has(file);
  const entries = splitNul(git(cwd, "diff", "--name-status", "-M", "-z", `HEAD...${main}`));
  const dropped: Array<string> = [];
  for (let index = 0; index < entries.length;) {
    const status = entries[index]!;
    const paths = entries.slice(index + 1, index + (/^[RC]/u.test(status) ? 3 : 2));
    index += paths.length + 1;
    if (deletedHere(paths[0]!)) dropped.push(...paths.filter((path) => !tracked.has(path)));
  }
  if (dropped.length > 0)
    git(cwd, "--literal-pathspecs", "rm", "-f", "--ignore-unmatch", "--", ...dropped);
  return dropped;
}

export function preserveOwnedBots(cwd: string, main: string) {
  const tracked = new Set(splitNul(git(cwd, "ls-tree", "-r", "--name-only", "-z", "HEAD")));
  const changed = splitNul(git(cwd, "diff", "--name-only", "--no-renames", "-z", `HEAD...${main}`));
  const collisions = changed.filter(isNukoOwnedBotPath);
  const kept = collisions.filter((file) => tracked.has(file));
  const dropped = collisions.filter((file) => !tracked.has(file));
  if (kept.length > 0)
    git(
      cwd,
      "--literal-pathspecs",
      "restore",
      "--source=HEAD",
      "--staged",
      "--worktree",
      "--",
      ...kept,
    );
  if (dropped.length > 0)
    git(cwd, "--literal-pathspecs", "rm", "-f", "--ignore-unmatch", "--", ...dropped);
  return collisions;
}

/**
 * Resolves what a merge of `main` can settle by rule. `tools` is an installed Nuko build whose
 * rebrand script and dependencies to use. Undefined installs this checkout's own; null, on a host
 * that never installs, leaves paths that only differ by branding to whoever resolves the merge.
 */
export async function resolveMerge(
  cwd: string,
  main: string,
  note: (text: string) => void,
  tools?: string | null,
) {
  const conflicts = unstaged(cwd);
  for (const file of conflicts) {
    const catalog = /^apps\/(?:web|mobile|desktop)\/src\/i18n\/translations\/[^/]+\.json$/.test(
      file,
    );
    if (catalog && stages(cwd, file)[2] === undefined) {
      git(cwd, "rm", "--quiet", "--", file);
      note(`Took upstream's deletion of ${file}`);
      continue;
    }
    if (catalog || /(?:^|\/)package\.json$/.test(file)) {
      try {
        const [base, ours, theirs] = stages(cwd, file).map((blob) =>
          blob === undefined ? undefined : JSON.parse(blob),
        );
        const merged =
          catalog && record(ours) && record(theirs) && (record(base) || base === undefined)
            ? mergeCatalog(base, ours, theirs)
            : mergeValue(base, ours, theirs);
        if (merged === undefined) continue;
        if (!catalog && record(merged)) {
          for (const group of [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
          ]) {
            const entries = merged[group];
            if (record(entries)) {
              merged[group] = Object.fromEntries(
                Object.keys(entries)
                  .sort()
                  .map((key) => [key, entries[key]]),
              );
            }
          }
        }
        NodeFS.writeFileSync(NodePath.join(cwd, file), JSON.stringify(merged, null, 2) + "\n");
        git(cwd, "add", "--", file);
        note(`Merged JSON keys in ${file}`);
      } catch (error) {
        if (!(error instanceof Overlap || error instanceof SyntaxError)) throw error;
      }
    }
    if (file === "pnpm-lock.yaml") {
      git(cwd, "restore", "--source", main, "--staged", "--worktree", "--", file);
      note("Used upstream main's lockfile as the regeneration base.");
    }
  }

  const branding =
    tools === null ? undefined : NodePath.join(tools ?? cwd, "scripts/lib/nuko/rebrand.ts");
  const remaining = unstaged(cwd);
  if (
    branding !== undefined &&
    NodeFS.existsSync(branding) &&
    remaining.length > 0 &&
    !remaining.some((file) => /(?:^|\/)(?:package\.json|pnpm-(?:lock|workspace)\.yaml)$/.test(file))
  ) {
    if (tools === undefined) toolchain(cwd).vp(["i", "--no-frozen-lockfile"]);
    const { rebrandSource } = (await import(NodeURL.pathToFileURL(branding).href)) as {
      rebrandSource: (path: string, source: string) => string;
    };
    for (const file of remaining) {
      const [base, ours, theirs] = stages(cwd, file);
      if (
        base !== undefined &&
        ours !== undefined &&
        theirs !== undefined &&
        rebrandSource(file, base) === ours
      ) {
        NodeFS.writeFileSync(NodePath.join(cwd, file), theirs);
        git(cwd, "add", "--", file);
        note(`Took upstream's version of ${file} for rebranding.`);
      }
    }
  }
  preserveThreadLinkOrigins(cwd, note);
}
