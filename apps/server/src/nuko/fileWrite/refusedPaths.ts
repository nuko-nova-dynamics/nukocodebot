// @effect-diagnostics nodeBuiltinImport:off - Compare the native paths used by the filesystem.
import * as NodePath from "node:path";
import { refusedPathReason } from "../fileRead/refusedPaths.ts";

const fold = (path: string) => NodePath.resolve(path).normalize("NFC").toLowerCase();
const within = (root: string, path: string) => {
  const relative = NodePath.relative(fold(root), fold(path));
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
};

export function refusedWritePath(path: string, home: string, protectedFolders: string[]) {
  const readRefusal = refusedPathReason(path, home, protectedFolders);
  if (readRefusal !== undefined) return readRefusal;
  const parts = fold(path).split(NodePath.sep);
  if (parts.includes(".git")) return "it holds Git metadata";
  if (
    parts.some(
      (part, index) =>
        (part === ".nuko" || part === ".t3") &&
        (parts.length <= index + 2 ||
          (parts[index + 1] !== "scratch" && parts[index + 1] !== "worktrees")),
    )
  )
    return "it holds app data";
  const name = parts.at(-1);
  if (
    [
      ".zshrc",
      ".bashrc",
      ".profile",
      ".zprofile",
      ".bash_profile",
      ".bash_login",
      ".zshenv",
      ".zlogin",
      ".zlogout",
      ".bash_logout",
    ].some((file) => name === file) ||
    ["Library/LaunchAgents", ".config/systemd", ".config/autostart"].some((folder) =>
      within(NodePath.join(home, folder), path),
    ) ||
    [
      "etc",
      "private/etc",
      ...["var/spool/cron", "var/cron", "usr/lib/cron", "var/at"].flatMap((folder) => [
        folder,
        `private/${folder}`,
      ]),
      "Library/LaunchAgents",
      "Library/LaunchDaemons",
      "usr/lib/systemd",
    ].some((folder) => within(NodePath.join(NodePath.parse(path).root, folder), path))
  )
    return "it configures system, login, or scheduled processes";
  return undefined;
}

/** Why a Bot may not change `path` itself: it is inside its home project, which workers change. */
export function refusedHomePath(path: string, homeRoots: ReadonlyArray<string>) {
  return homeRoots.some((root) => within(root, path))
    ? "it is in your home project. Send changes to its files to a worker thread with t3_thread_launch, with review"
    : undefined;
}
