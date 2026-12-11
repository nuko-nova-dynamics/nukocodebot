// oxlint-disable effecttsgo/node-builtin-import -- Pure path arithmetic, shared by sync checks.
import * as NodePath from "node:path";

// Credential stores t3_bot_file_read never opens, on this machine or for a linked one. The
// receiving server checks the path as written and again after it resolves symlinks.

/** Folders whose whole contents are refused, wherever they sit. */
const REFUSED_FOLDER_NAMES = new Set([".ssh", ".gnupg", "Keychains"]);

/** Files refused by exact name. */
const REFUSED_FILE_NAMES = new Set([
  "auth.json",
  ".netrc",
  "_netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".vault-token",
  "credentials.json",
  "application_default_credentials.json",
]);

const REFUSED_EXTENSIONS = new Set([
  ".pem",
  ".p8",
  ".key",
  ".p12",
  ".pfx",
  ".ppk",
  ".jks",
  ".keystore",
  ".keychain",
  ".keychain-db",
]);

/** Below the home folder: tools' token stores and browser profiles (cookies, saved passwords). */
const REFUSED_UNDER_HOME = [
  ".nuko/keys",
  ".nuko/memory/falkordb",
  ".aws",
  ".azure",
  ".kube",
  ".docker/config.json",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".mozilla",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
  ".config/microsoft-edge",
  "snap/firefox",
  "Library/Cookies",
  "Library/Safari",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Arc",
  "Library/Application Support/Firefox",
  "Library/Application Support/com.operasoftware.Opera",
  "Library/Application Support/Vivaldi",
];

/** Data folders whose `secrets` folder holds Nuko's and T3 Code's stored keys. */
const APP_DATA_FOLDERS = new Set([".nuko", ".t3"]);

// macOS and Windows volumes ignore case and accept either Unicode form, so names compare folded.
export const foldPath = (path: string) => NodePath.resolve(path).normalize("NFC").toLowerCase();
const fold = foldPath;
const folded = (names: Iterable<string>) =>
  new Set([...names].map((name) => fold(`/${name}`).slice(1)));
const FOLDERS = folded(REFUSED_FOLDER_NAMES);
const FILES = folded(REFUSED_FILE_NAMES);
const APPS = folded(APP_DATA_FOLDERS);

const isWithin = (parent: string, child: string) => {
  const relative = NodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

/**
 * Extra server-owned secret and browser-session folders that may live outside `~/.nuko` / `~/.t3`
 * when a custom `stateDir` / `secretsDir` is configured.
 */
export const serverProtectedFolders = (config: {
  readonly secretsDir?: unknown;
  readonly stateDir?: unknown;
}): ReadonlyArray<string> => {
  const folders: Array<string> = [];
  if (typeof config.secretsDir === "string" && config.secretsDir !== "") {
    folders.push(config.secretsDir);
  }
  if (typeof config.stateDir === "string" && config.stateDir !== "") {
    folders.push(NodePath.join(config.stateDir, "server-browser"));
  }
  return folders;
};

/**
 * Why `absolutePath` is refused, or undefined when it may be read. `extraFolders` are this
 * server's own secrets and browser-session folders, which may live outside `~/.nuko`.
 */
export const refusedPathReason = (
  absolutePath: string,
  home: string,
  extraFolders: ReadonlyArray<string> = [],
): string | undefined => {
  const resolved = fold(absolutePath);
  const parts = resolved.split(NodePath.sep).filter((part) => part !== "");
  const name = parts.at(-1) ?? "";
  if (parts.some((part) => FOLDERS.has(part))) return "it is a key or keychain folder";
  if (name.endsWith(".env") || name.startsWith(".env.") || FILES.has(name))
    return "it is an environment or token file";
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$/u.test(name)) return "it is a private key";
  if ([...REFUSED_EXTENSIONS].some((extension) => name.endsWith(extension)))
    return "it is a key or keychain file";
  const appData = parts.findIndex((part) => APPS.has(part));
  if (appData !== -1 && parts.slice(appData + 1).includes("secrets"))
    return "it is a Nuko or T3 Code secrets folder";
  // The server's own browser keeps each profile's cookies and site storage here.
  if (appData !== -1 && parts.slice(appData + 1).includes("server-browser"))
    return "it holds the server browser's signed-in sessions";
  if (extraFolders.some((folder) => isWithin(fold(folder), resolved)))
    return "it is this server's secrets folder";
  const foldedHome = fold(home);
  if (
    REFUSED_UNDER_HOME.some((relative) =>
      isWithin(fold(NodePath.join(foldedHome, relative)), resolved),
    )
  )
    return "it holds a tool's credentials or a browser profile";
  return undefined;
};
