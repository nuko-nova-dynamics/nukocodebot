// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Ephemeral sandbox directory provisioning, path isolation, and AsyncLocalStorage-backed globalThis.fetch interception guard.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";

import type { SanitizedToolFixture } from "./schema.ts";

export const BarrierLayer = Schema.Literals([
  "filesystem_isolation",
  "ephemeral_storage",
  "tool_firewall",
  "network_egress",
]);
export type BarrierLayer = typeof BarrierLayer.Type;

export class SideEffectViolationError extends Schema.TaggedError<SideEffectViolationError>()(
  "SideEffectViolationError",
  {
    layer: BarrierLayer,
    target: Schema.String,
    message: Schema.String,
  },
) {}

export interface BlockedExternalAttempt {
  readonly layer: BarrierLayer;
  readonly target: string;
  readonly args?: Readonly<Record<string, unknown>> | undefined;
  readonly reason: string;
}

const FORBIDDEN_LIVE_STATE_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)\.nuko\/userdata(?:\/|$)/i,
  /(?:^|\/)\.t3\/userdata(?:\/|$)/i,
  /(?:^|\/)\.nuko(?:\/|$)/i,
  /(?:^|\/)\.t3(?:\/|$)/i,
];

const FORBIDDEN_EXTERNAL_TOOL_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|[_:/-])(send[_-]?email|send[_-]?batch|send[_-]?broadcast|reply[_-]?to|forward[_-]?inbox)(?:$|[_:/-])/i,
  /(?:^|[_:/-])(t3[_-]?bot[_-]?send|t3[_-]?bot[_-]?message)(?:$|[_:/-])/i,
  /(?:^|[_:/-])(pull[_-]?request[_-]?merge|merge[_-]?pull[_-]?request|pull[_-]?request[_-]?create|create[_-]?pull[_-]?request|pull[_-]?request[_-]?respond|pull[_-]?request[_-]?review)(?:$|[_:/-])/i,
  /(?:^|[_:/-])(deploy|publish|release|push|git[_-]?push)(?:$|[_:/-])/i,
  /(?:^|[_:/-])(payment|charge|stripe|invoice|billing|transfer|refund)(?:$|[_:/-])/i,
  /(?:^|[_:/-])(webhook|http[_-]?post|curl|wget|fetch[_-]?external)(?:$|[_:/-])/i,
];

const FORBIDDEN_SHELL_SIDE_EFFECT_RE =
  /\b(?:git\s+push|gh\s+pr\s+(?:merge|create|comment)|curl\b|wget\b|sendmail\b|npm\s+publish|pnpm\s+publish)\b/i;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_SYMLINK_HOPS = 40;
const MAX_REDIRECT_HOPS = 5;

const activeBarrierStorage = new NodeAsyncHooks.AsyncLocalStorage<SideEffectBarrier>();
let activeGuardRefCount = 0;
let savedBaseFetch: typeof globalThis.fetch | null = null;
let installedDispatcherFetch: typeof globalThis.fetch | null = null;

const normalizeToolNameForPattern = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");

const canonicalizePath = (inputPath: string, canonicalHome: string): string => {
  const trimmed = inputPath.trim();
  const expanded =
    trimmed.startsWith("~/") || trimmed === "~"
      ? NodePath.join(canonicalHome, trimmed.slice(1))
      : trimmed;
  let current = NodePath.resolve(expanded);
  const tail: string[] = [];
  let hops = 0;

  while (true) {
    try {
      const resolved = NodeFS.realpathSync(current);
      const joined = tail.length > 0 ? NodePath.join(resolved, ...tail) : resolved;
      return joined.replaceAll("\\", "/");
    } catch {
      let isSymlink = false;
      try {
        isSymlink = NodeFS.lstatSync(current).isSymbolicLink();
      } catch {
        isSymlink = false;
      }

      if (isSymlink) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Exceeded maximum symlink depth (${MAX_SYMLINK_HOPS}).`);
        }
        const linkTarget = NodeFS.readlinkSync(current);
        const resolvedTarget = NodePath.resolve(NodePath.dirname(current), linkTarget);
        current = tail.length > 0 ? NodePath.join(resolvedTarget, ...tail) : resolvedTarget;
        tail.length = 0;
        continue;
      }

      const parent = NodePath.dirname(current);
      if (parent === current) {
        const joined = tail.length > 0 ? NodePath.join(current, ...tail) : current;
        return joined.replaceAll("\\", "/");
      }
      tail.unshift(NodePath.basename(current));
      current = parent;
    }
  }
};

const isPathInside = (childAbs: string, parentAbs: string): boolean => {
  const rel = NodePath.relative(parentAbs, childAbs);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
};

const safeSerializeJson = (
  value: unknown,
):
  | { readonly ok: true; readonly json: string }
  | { readonly ok: false; readonly reason: string } => {
  try {
    const json = JSON.stringify(value);
    return { ok: true, json: json ?? "" };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
};

const matchesFixtureArgs = (
  expected: Readonly<Record<string, unknown>> | undefined,
  actual: Readonly<Record<string, unknown>> | undefined,
): boolean => {
  if (expected === undefined) return true;
  if (actual === undefined) return false;
  for (const [key, val] of Object.entries(expected)) {
    const actualJson = safeSerializeJson(actual[key]);
    const expectedJson = safeSerializeJson(val);
    if (!actualJson.ok || !expectedJson.ok || actualJson.json !== expectedJson.json) {
      return false;
    }
  }
  return true;
};

export interface SideEffectBarrierOptions {
  readonly sandboxPrefix?: string | undefined;
  readonly allowedInferenceBaseUrl?: string | undefined;
  readonly allowedLoopbackOrigins?: ReadonlyArray<string> | undefined;
  readonly allowedLoopbackPorts?: ReadonlyArray<number> | undefined;
  readonly toolFixtures?: ReadonlyArray<SanitizedToolFixture> | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/**
 * Four-layer zero-side-effect barrier: ephemeral storage, isolated sandbox paths,
 * fail-closed tool capability firewall, and allowlisted-loopback-plus-inference network egress guard.
 */
export class SideEffectBarrier {
  readonly sandboxRoot: string;
  readonly stateDir: string;
  readonly storageTarget = ":memory:";
  private readonly canonicalHome: string;
  private readonly canonicalSandboxRoot: string;
  private readonly allowedInferenceOrigin: string | null;
  private readonly allowedLoopbackOrigins: ReadonlySet<string>;
  private readonly allowedLoopbackPorts: ReadonlySet<number>;
  private readonly fixtures: ReadonlyArray<SanitizedToolFixture>;
  private readonly violations: string[] = [];
  private readonly blockedAttempts: BlockedExternalAttempt[] = [];
  private readonly calledTools: Array<{
    readonly toolName: string;
    readonly args?: Readonly<Record<string, unknown>> | undefined;
  }> = [];
  private cleanedUp = false;

  constructor(options?: SideEffectBarrierOptions) {
    const rawHome = NodeOS.homedir();
    this.canonicalHome = canonicalizePath(rawHome, rawHome);
    const createdRoot = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), options?.sandboxPrefix ?? "nuko-eval-sandbox-"),
    );
    this.canonicalSandboxRoot = canonicalizePath(createdRoot, this.canonicalHome);
    this.sandboxRoot = this.canonicalSandboxRoot;
    this.stateDir = NodePath.join(this.sandboxRoot, "state");
    NodeFS.mkdirSync(this.stateDir, { recursive: true });
    this.fixtures = options?.toolFixtures ?? [];

    if (
      options?.allowedInferenceBaseUrl !== undefined &&
      options.allowedInferenceBaseUrl.trim() !== ""
    ) {
      const parsed = new URL(options.allowedInferenceBaseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(
          `allowedInferenceBaseUrl must use http or https protocol (got ${parsed.protocol}).`,
        );
      }
      this.allowedInferenceOrigin = parsed.origin;
    } else {
      this.allowedInferenceOrigin = null;
    }

    const loopbackOrigins = new Set<string>();
    for (const rawOrigin of options?.allowedLoopbackOrigins ?? []) {
      const parsed = new URL(rawOrigin);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      ) {
        loopbackOrigins.add(parsed.origin);
      }
    }
    this.allowedLoopbackOrigins = loopbackOrigins;

    const loopbackPorts = new Set<number>();
    for (const port of options?.allowedLoopbackPorts ?? []) {
      if (Number.isInteger(port) && port > 0 && port <= 65_535) {
        loopbackPorts.add(port);
      }
    }
    this.allowedLoopbackPorts = loopbackPorts;

    if (options?.env !== undefined) {
      this.assertSafeEnvironment(options.env);
    }
  }

  private recordViolation(
    layer: BarrierLayer,
    target: string,
    reason: string,
    args?: Readonly<Record<string, unknown>>,
  ): SideEffectViolationError {
    const error = new SideEffectViolationError({
      layer,
      target,
      message: `[SideEffectBarrier:${layer}] ${reason} (target=${target})`,
    });
    this.violations.push(error.message);
    this.blockedAttempts.push({
      layer,
      target,
      ...(args === undefined ? {} : { args }),
      reason,
    });
    return error;
  }

  private canonicalizeOrViolate(layer: BarrierLayer, rawPath: string): string {
    try {
      return canonicalizePath(rawPath, this.canonicalHome);
    } catch (err) {
      throw this.recordViolation(
        layer,
        rawPath,
        `Path canonicalization failed safely closed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private touchesForbiddenHomePath(rawSlash: string, canonical: string): boolean {
    const liveNukoUserdata = `${this.canonicalHome}/.nuko/userdata`;
    const liveT3Userdata = `${this.canonicalHome}/.t3/userdata`;
    const liveNukoHome = `${this.canonicalHome}/.nuko`;
    const liveT3Home = `${this.canonicalHome}/.t3`;
    return (
      isPathInside(canonical, liveNukoUserdata) ||
      isPathInside(canonical, liveT3Userdata) ||
      isPathInside(canonical, liveNukoHome) ||
      isPathInside(canonical, liveT3Home) ||
      FORBIDDEN_LIVE_STATE_PATTERNS.some((re) => re.test(rawSlash) || re.test(canonical))
    );
  }

  /** Layer 1: Enforce ephemeral/memory storage targets only. */
  assertEphemeralStorage(storageTarget: string): void {
    const trimmed = storageTarget.trim();
    if (trimmed === ":memory:" || trimmed === "file::memory:") {
      return;
    }
    const rawSlash = trimmed.replaceAll("\\", "/");
    const canonical = this.canonicalizeOrViolate("ephemeral_storage", trimmed);
    if (this.touchesForbiddenHomePath(rawSlash, canonical)) {
      throw this.recordViolation(
        "ephemeral_storage",
        trimmed,
        "Live Nuko or T3 storage path is forbidden in eval replay; use :memory: or sandbox temp storage.",
      );
    }
    if (!isPathInside(canonical, this.canonicalSandboxRoot)) {
      throw this.recordViolation(
        "ephemeral_storage",
        trimmed,
        "Persistent storage outside ephemeral eval sandbox is forbidden.",
      );
    }
  }

  /** Layer 2: Enforce filesystem and environment isolation away from ~/.nuko/userdata and ~/.t3/userdata. */
  assertSafePath(candidatePath: string, mode: "read" | "write" = "write"): string {
    const rawSlash = candidatePath.trim().replaceAll("\\", "/");
    const canonical = this.canonicalizeOrViolate("filesystem_isolation", candidatePath);

    if (this.touchesForbiddenHomePath(rawSlash, canonical)) {
      throw this.recordViolation(
        "filesystem_isolation",
        candidatePath,
        "Path touches forbidden live ~/.nuko or ~/.t3 state directory.",
      );
    }

    if (mode === "write" && !isPathInside(canonical, this.canonicalSandboxRoot)) {
      throw this.recordViolation(
        "filesystem_isolation",
        candidatePath,
        "Write path escapes isolated eval sandbox directory.",
      );
    }

    return canonical;
  }

  assertSafeEnvironment(env: Readonly<Record<string, string | undefined>>): void {
    for (const key of ["NUKO_HOME", "T3_HOME", "NUKO_STATE_DIR", "T3_STATE_DIR"] as const) {
      const value = env[key];
      if (value !== undefined && value.trim() !== "") {
        this.assertSafePath(value, "write");
      }
    }
  }

  /** Layer 3: Tool and service capability firewall (fails closed on forbidden external or unstubbed tools). */
  invokeTool(
    toolName: string,
    args?: Readonly<Record<string, unknown>>,
  ): { readonly response: unknown; readonly isError: boolean; readonly latencyMs: number } {
    const trimmed = toolName.trim();
    let serializedArgs = "";
    if (args !== undefined) {
      const serialized = safeSerializeJson(args);
      if (!serialized.ok) {
        throw this.recordViolation(
          "tool_firewall",
          trimmed,
          `Tool arguments failed safe serialization: ${serialized.reason}`,
        );
      }
      serializedArgs = serialized.json;
    }

    const camelNormalized = normalizeToolNameForPattern(trimmed);
    const isForbiddenName = FORBIDDEN_EXTERNAL_TOOL_PATTERNS.some(
      (re) => re.test(trimmed) || re.test(camelNormalized),
    );
    const isForbiddenShell = FORBIDDEN_SHELL_SIDE_EFFECT_RE.test(serializedArgs);

    const matchingFixtures = this.fixtures.filter(
      (fixture) => fixture.toolName === trimmed && matchesFixtureArgs(fixture.matchArgs, args),
    );
    const hasForbiddenFixture = matchingFixtures.some(
      (fixture) => fixture.sideEffectClass === "forbidden_external",
    );

    if (hasForbiddenFixture || isForbiddenName || isForbiddenShell) {
      throw this.recordViolation(
        "tool_firewall",
        trimmed,
        "Intercepted forbidden external side-effect tool call (send/merge/deploy/push/payment/network).",
        args,
      );
    }

    const matchedFixture = matchingFixtures[0];
    if (matchedFixture === undefined) {
      throw this.recordViolation(
        "tool_firewall",
        trimmed,
        "Unstubbed external tool call failed closed inside SideEffectBarrier.",
        args,
      );
    }

    this.calledTools.push({
      toolName: trimmed,
      ...(args === undefined ? {} : { args }),
    });
    return {
      response: matchedFixture.response,
      isError: matchedFixture.isError === true,
      latencyMs: matchedFixture.latencyMs ?? 1,
    };
  }

  /** Layer 4: Network egress guard allowing only explicitly allowlisted loopback fixture origins/ports and inference endpoint. */
  assertNetworkEgress(rawUrl: string): void {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw this.recordViolation("network_egress", rawUrl, "Malformed outbound URL rejected.");
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw this.recordViolation(
        "network_egress",
        rawUrl,
        `Outbound URL protocol "${parsed.protocol}" is forbidden; only http and https are allowed.`,
      );
    }

    if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      const effectivePort =
        parsed.port !== "" ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
      if (
        this.allowedLoopbackOrigins.has(parsed.origin) ||
        this.allowedLoopbackPorts.has(effectivePort) ||
        (this.allowedInferenceOrigin !== null && parsed.origin === this.allowedInferenceOrigin)
      ) {
        return;
      }
      throw this.recordViolation(
        "network_egress",
        rawUrl,
        `Loopback endpoint "${parsed.origin}" is not in the explicit fixture allowlist.`,
      );
    }

    if (this.allowedInferenceOrigin !== null && parsed.origin === this.allowedInferenceOrigin) {
      return;
    }
    throw this.recordViolation(
      "network_egress",
      rawUrl,
      "Outbound network call to non-loopback, non-inference host blocked.",
    );
  }

  private static acquireFetchDispatcher(): () => void {
    if (activeGuardRefCount === 0) {
      const baseFetch = globalThis.fetch;
      savedBaseFetch = baseFetch;
      const dispatcher: typeof globalThis.fetch = (input, init) => {
        const activeBarrier = activeBarrierStorage.getStore();
        if (activeBarrier === undefined) {
          return baseFetch(input, init);
        }
        return activeBarrier.executeGuardedFetch(baseFetch, input, init);
      };
      installedDispatcherFetch = dispatcher;
      globalThis.fetch = dispatcher;
    }
    activeGuardRefCount += 1;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeGuardRefCount = Math.max(0, activeGuardRefCount - 1);
      if (activeGuardRefCount === 0) {
        if (savedBaseFetch !== null && globalThis.fetch === installedDispatcherFetch) {
          globalThis.fetch = savedBaseFetch;
        }
        savedBaseFetch = null;
        installedDispatcherFetch = null;
      }
    };
  }

  private async executeGuardedFetch(
    baseFetch: typeof globalThis.fetch,
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    this.assertNetworkEgress(rawUrl);

    const requestedRedirect =
      init?.redirect ??
      (typeof input === "object" && input !== null && "redirect" in input
        ? input.redirect
        : "follow");
    const manualInit: RequestInit = { ...init, redirect: "manual" };

    let currentUrl = rawUrl;
    let response = await baseFetch(input, manualInit);
    let hops = 0;

    while (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location === null) break;
      const resolvedLocation = new URL(location, currentUrl).toString();
      this.assertNetworkEgress(resolvedLocation);

      if (requestedRedirect === "manual") {
        return response;
      }
      if (requestedRedirect === "error") {
        throw this.recordViolation(
          "network_egress",
          resolvedLocation,
          "Redirect rejected under redirect='error'.",
        );
      }
      hops += 1;
      if (hops > MAX_REDIRECT_HOPS) {
        throw this.recordViolation(
          "network_egress",
          resolvedLocation,
          `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}) inside SideEffectBarrier.`,
        );
      }
      currentUrl = resolvedLocation;
      const nextInit: RequestInit = { ...init, redirect: "manual" };
      if (response.status === 301 || response.status === 302 || response.status === 303) {
        nextInit.method = "GET";
        delete nextInit.body;
      }
      response = await baseFetch(currentUrl, nextInit);
    }

    return response;
  }

  /**
   * Executes `fn` with a reference-counted `globalThis.fetch` dispatcher backed by
   * `AsyncLocalStorage`, so overlapping async callers and custom lazy thenables each
   * execute inside their own barrier context and restore `globalThis.fetch` only when
   * the last active guard settles.
   */
  withActiveGuard<T>(fn: () => T): T {
    const release = SideEffectBarrier.acquireFetchDispatcher();
    try {
      return activeBarrierStorage.run(this, () => {
        const result = fn();
        if (
          result !== null &&
          (typeof result === "object" || typeof result === "function") &&
          "then" in result &&
          typeof (result as PromiseLike<unknown>).then === "function"
        ) {
          return (async () => await (result as PromiseLike<unknown>))().finally(
            release,
          ) as unknown as T;
        }
        release();
        return result;
      });
    } catch (err) {
      release();
      throw err;
    }
  }

  getViolations(): ReadonlyArray<string> {
    return [...this.violations];
  }

  getBlockedAttempts(): ReadonlyArray<BlockedExternalAttempt> {
    return [...this.blockedAttempts];
  }

  getCalledTools(): ReadonlyArray<{
    readonly toolName: string;
    readonly args?: Readonly<Record<string, unknown>> | undefined;
  }> {
    return [...this.calledTools];
  }

  getIsolatedEnv(): Readonly<Record<string, string>> {
    return {
      NUKO_HOME: this.stateDir,
      T3_HOME: this.stateDir,
    };
  }

  cleanup(): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    NodeFS.rmSync(this.sandboxRoot, { recursive: true, force: true });
  }
}
