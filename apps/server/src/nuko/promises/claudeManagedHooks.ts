import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const managedDirectory = (platform: string) =>
  platform === "darwin"
    ? "/Library/Application Support/ClaudeCode"
    : platform === "win32"
      ? "C:\\Program Files\\ClaudeCode"
      : "/etc/claude-code";

/**
 * Whether Claude's managed settings run hooks, which a run's `disableAllHooks` cannot stop
 * (https://code.claude.com/docs/en/hooks). An unreadable file counts as hooks. Settings from MDM
 * or a server are not on disk and are not seen.
 */
export const nukoClaudeManagedHooks = () =>
  HostProcess.Platform.pipe(
    Effect.flatMap((platform) => nukoClaudeManagedHooksIn(managedDirectory(platform))),
  );

export const nukoClaudeManagedHooksIn = Effect.fn("Nuko.claudeManagedHooks")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dropIns = path.join(directory, "managed-settings.d");
  const files = [
    path.join(directory, "managed-settings.json"),
    ...(yield* fs.readDirectory(dropIns).pipe(
      Effect.map((names) =>
        names.filter((name) => name.endsWith(".json")).map((name) => path.join(dropIns, name)),
      ),
      Effect.orElseSucceed(() => [] as Array<string>),
    )),
  ];
  let hooks = false;
  for (const file of files) {
    if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true)))) continue;
    const text = yield* fs.readFileString(file).pipe(Effect.option);
    if (text._tag === "None") return true;
    const parsed = yield* decodeJson(text.value).pipe(Effect.option);
    if (parsed._tag === "None") return true;
    const value = parsed.value;
    const settings =
      value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
    // A managed disableAllHooks stops every hook, managed ones included.
    if (settings.disableAllHooks === true) return false;
    const declared = settings.hooks;
    if (declared !== null && typeof declared === "object" && Object.keys(declared).length > 0) {
      hooks = true;
    }
  }
  return hooks;
});
