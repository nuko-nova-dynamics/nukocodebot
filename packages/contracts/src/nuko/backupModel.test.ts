import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId } from "../providerInstance.ts";
import { type NukoProviderHealth, nukoProviderTrouble, nukoSwitchTarget } from "./backupModel.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const fx = ProviderInstanceId.make("fx");

const provider = (
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<string>,
  patch: Partial<NukoProviderHealth> = {},
): NukoProviderHealth => ({
  instanceId,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: models.map((slug, i) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
    ...(i === 0 ? { isDefault: true } : {}),
  })),
  ...patch,
});

describe("nukoProviderTrouble", () => {
  const ready = provider(claude, ["opus"]);
  const withProjectModel = provider(claude, ["opus"], {
    workspaceSnapshots: [
      {
        cwd: "/home/user/acme",
        checkedAt: "2026-12-01T00:00:00.000Z",
        slashCommands: [],
        skills: [],
        models: [{ slug: "acme-tuned", name: "Acme tuned", isCustom: true, capabilities: null }],
      },
    ],
  });

  it.each([
    [
      "signed out",
      provider(claude, ["opus"], { auth: { status: "unauthenticated" } }),
      "opus",
      undefined,
      "signed_out",
    ],
    [
      "provider error status",
      provider(claude, ["opus"], { status: "error" }),
      "opus",
      undefined,
      "provider_down",
    ],
    ["missing provider", undefined, "opus", undefined, "provider_down"],
    ["removed model", ready, "sonnet-4", undefined, "model_removed"],
    ["healthy model", ready, "opus", undefined, null],
    ["transport_error", ready, "opus", { class: "transport_error" }, "provider_down"],
    [
      "529 error",
      ready,
      "opus",
      { class: "provider_error", code: "api_error_529" },
      "provider_down",
    ],
    [
      "too many failed attempts",
      ready,
      "opus",
      { class: "provider_error", code: "responseTooManyFailedAttempts" },
      "provider_down",
    ],
    [
      "idle timeout stream",
      ready,
      "opus",
      {
        class: "provider_error",
        code: "other",
        message: "stream disconnected before completion: idle timeout",
      },
      "provider_down",
    ],
    [
      "content_filter stream",
      ready,
      "opus",
      {
        class: "provider_error",
        code: "other",
        message:
          "stream disconnected before completion: Incomplete response returned, reason: content_filter",
      },
      null,
    ],
    [
      "401 overrides ready",
      ready,
      "opus",
      { class: "provider_error", code: "api_error_401" },
      "signed_out",
    ],
    [
      "unauthorized overrides ready",
      ready,
      "opus",
      { class: "provider_error", code: "unauthorized" },
      "signed_out",
    ],
    [
      "modelNotFound overrides ready",
      ready,
      "opus",
      { class: "provider_error", code: "modelNotFound" },
      "model_removed",
    ],
    ["workspace snapshot model", withProjectModel, "acme-tuned", undefined, null],
    [
      "incomplete model list",
      provider(claude, ["opus"], { modelsIncomplete: true }),
      "sonnet-4",
      undefined,
      null,
    ],
  ] as const)("%s", (_label, health, model, failure, expected) => {
    expect(nukoProviderTrouble(health, model, failure)).toBe(expected);
  });
});

describe("nukoSwitchTarget", () => {
  const failed = { instanceId: claude, model: "opus" };
  const signedOutClaude = provider(claude, ["opus"], { auth: { status: "unauthenticated" } });
  const providers = [signedOutClaude, provider(codex, ["gpt-6.2-sol", "gpt-6-luna"])];

  it("prefers backup, then healthy fallback, same provider for removed model, and skips signed-out sub-providers", () => {
    const backup = { instanceId: codex, model: "gpt-6-luna" };
    expect(nukoSwitchTarget(providers, failed, "signed_out", { backup })).toEqual(backup);
    expect(nukoSwitchTarget(providers, failed, "signed_out")).toEqual({
      instanceId: codex,
      model: "gpt-6.2-sol",
    });
    expect(
      nukoSwitchTarget(
        [provider(claude, ["opus"])],
        { instanceId: claude, model: "sonnet-4" },
        "model_removed",
      ),
    ).toEqual({ instanceId: claude, model: "opus" });
    expect(
      nukoSwitchTarget(
        [signedOutClaude, provider(codex, ["gpt-6.2-sol"], { status: "warning" })],
        failed,
        "signed_out",
      ),
    ).toEqual({ instanceId: codex, model: "gpt-6.2-sol" });
    expect(nukoSwitchTarget([signedOutClaude], failed, "signed_out")).toBeNull();

    const fxWarning: NukoProviderHealth = {
      ...provider(fx, []),
      status: "warning",
      models: [
        { slug: "default", name: "Default", isDefault: true, isCustom: false, capabilities: null },
        {
          slug: "codex:gpt-5.5",
          name: "gpt-5.5",
          subProvider: "Codex",
          isCustom: false,
          capabilities: null,
        },
      ],
      subProviders: [
        { name: "Vercel AI Gateway", unavailableReason: "Signed out." },
        { name: "Codex" },
      ],
    };
    const fxDefault = { instanceId: fx, model: "default" };
    expect(nukoProviderTrouble(fxWarning, "default")).toBeNull();
    expect(
      nukoSwitchTarget([signedOutClaude, fxWarning], failed, "signed_out", {
        userDefault: fxDefault,
        lastUsed: () => fxDefault,
      }),
    ).toEqual({ instanceId: fx, model: "codex:gpt-5.5" });
  });

  it("avoids top-tier defaults unless user-picked and skips refused/top-tier-only providers", () => {
    const codexAstra = provider(codex, ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"]);
    const pool = [signedOutClaude, codexAstra];
    const luna = { instanceId: codex, model: "gpt-6-luna" };
    const astra = { instanceId: codex, model: "gpt-6.2-astra" };
    expect(nukoSwitchTarget(pool, failed, "signed_out")).toEqual({
      instanceId: codex,
      model: "gpt-6.2-sol",
    });
    expect(nukoSwitchTarget(pool, failed, "signed_out", { lastUsed: () => luna })).toEqual(luna);
    expect(
      nukoSwitchTarget(pool, failed, "signed_out", { userDefault: astra, lastUsed: () => luna }),
    ).toEqual(astra);

    const sol = { instanceId: codex, model: "gpt-6.2-sol" };
    expect(
      nukoSwitchTarget([provider(codex, ["gpt-6.2-sol", "gpt-6-luna"])], sol, "model_removed"),
    ).toEqual(luna);
    const signedOutCodex = provider(codex, ["gpt-6.2-sol"], {
      auth: { status: "unauthenticated" },
    });
    const opusOnly = provider(claude, ["claude-opus-5-5"]);
    const withSonnet = provider(fx, ["claude-sonnet-5-5"]);
    expect(nukoSwitchTarget([signedOutCodex, opusOnly, withSonnet], sol, "signed_out")).toEqual({
      instanceId: fx,
      model: "claude-sonnet-5-5",
    });
    expect(nukoSwitchTarget([signedOutCodex, opusOnly], sol, "signed_out")).toEqual({
      instanceId: claude,
      model: "claude-opus-5-5",
    });
  });
});
