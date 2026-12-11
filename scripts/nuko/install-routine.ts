// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-console -- Standalone maintenance tooling.
import * as NodePath from "node:path";
import {
  args,
  checked,
  existingBuild,
  json,
  nukoPort,
  run,
  serverEntry,
  toolchain,
} from "./maintenance.ts";

/** Posts the checkout to a local catch-up route with a two-minute maintenance session. */
async function catchUpRoute<T>(
  repo: string,
  root: string,
  sandbox: string | undefined,
  route: "routine" | "run",
): Promise<T> {
  const runtime = json<{ port: number }>(NodePath.join(root, "userdata", "server-runtime.json"));
  if (
    !Number.isInteger(runtime.port) ||
    runtime.port < 1 ||
    runtime.port > 65535 ||
    (sandbox ? [3773, nukoPort].includes(runtime.port) : runtime.port !== nukoPort)
  )
    throw new Error("Start the Nuko server for this home before setting up its catch-up routine.");
  const active = sandbox
    ? (existingBuild(root, "current") ?? repo)
    : existingBuild(root, "current");
  if (!active) throw new Error("Install and start Nuko before setting up its catch-up routine.");
  const { node, env } = toolchain(active);
  const cli = (command: string[]) => [
    serverEntry,
    "auth",
    "session",
    ...command,
    "--base-dir",
    root,
  ];
  const issued = JSON.parse(
    checked(
      active,
      node,
      cli([
        "issue",
        "--scope",
        "environment:maintain",
        "--scope",
        "orchestration:operate",
        "--ttl",
        "2m",
        "--json",
      ]),
      env,
    ),
  ) as { sessionId: string; token: string };
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/api/nuko/catch-up/${route}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${issued.token}`, "content-type": "application/json" },
      body: JSON.stringify({ checkout: repo }),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 404)
      throw new Error("Update the running Nuko server before using its catch-up routine.");
    const payload = (await response.json()) as T & { reason?: string };
    if (!response.ok) throw new Error(payload.reason ?? "The catch-up routine request failed.");
    return payload;
  } finally {
    run(active, node, cli(["revoke", issued.sessionId]), env);
  }
}

export async function installCatchUpRoutine(repo: string, root: string, sandbox?: string) {
  const payload = await catchUpRoute<{ id: string; created: boolean }>(
    repo,
    root,
    sandbox,
    "routine",
  );
  console.log(`${payload.created ? "Created" : "Found"} Nuko catch-up routine ${payload.id}.`);
}

/** Starts a run of the catch-up routine now: a fresh worker thread under the chief. */
export async function startCatchUpAgent(repo: string, root: string, sandbox?: string) {
  return await catchUpRoute<{ threadId: string }>(repo, root, sandbox, "run");
}

if (import.meta.main) {
  const { repo, root, sandbox, dryRun } = args();
  if (dryRun) throw new Error("Use a sandbox server to test routine setup.");
  await installCatchUpRoutine(repo, root, sandbox);
}
