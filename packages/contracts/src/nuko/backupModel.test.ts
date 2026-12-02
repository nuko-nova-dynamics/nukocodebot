import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId } from "../providerInstance.ts";
import { type NukoProviderHealth, nukoProviderTrouble, nukoSwitchTarget } from "./backupModel.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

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
  models: models.map((slug, index) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
    ...(index === 0 ? { isDefault: true } : {}),
  })),
  ...patch,
});

describe("nukoProviderTrouble", () => {
  it("names a sign-out, an outage and a removed model, and nothing for a working model", () => {
    const signedOut = provider(claude, ["opus"], { auth: { status: "unauthenticated" } });
    expect(nukoProviderTrouble(signedOut, "opus")).toBe("signed_out");
    expect(nukoProviderTrouble(provider(claude, ["opus"], { status: "error" }), "opus")).toBe(
      "provider_down",
    );
    expect(nukoProviderTrouble(undefined, "opus")).toBe("provider_down");
    expect(nukoProviderTrouble(provider(claude, ["opus"]), "sonnet-4")).toBe("model_removed");
    expect(nukoProviderTrouble(provider(claude, ["opus"]), "opus")).toBeNull();
    expect(
      nukoProviderTrouble(provider(claude, ["opus"]), "opus", { class: "transport_error" }),
    ).toBe("provider_down");
    expect(
      nukoProviderTrouble(provider(claude, ["opus"]), "opus", {
        class: "provider_error",
        code: "api_error_529",
      }),
    ).toBe("provider_down");
    expect(
      nukoProviderTrouble(provider(claude, ["opus"]), "opus", {
        class: "provider_error",
        code: "responseTooManyFailedAttempts",
      }),
    ).toBe("provider_down");
    const streamGaveUp = (message: string) =>
      nukoProviderTrouble(provider(claude, ["opus"]), "opus", {
        class: "provider_error",
        code: "other",
        message,
      });
    expect(streamGaveUp("stream disconnected before completion: idle timeout")).toBe(
      "provider_down",
    );
    expect(
      streamGaveUp(
        "stream disconnected before completion: Incomplete response returned, reason: content_filter",
      ),
    ).toBeNull();
  });

  it("trusts the failure's sign-in and model codes over a stale provider check", () => {
    const ready = provider(claude, ["opus"]);
    for (const code of ["api_error_401", "unauthorized"])
      expect(nukoProviderTrouble(ready, "opus", { class: "provider_error", code })).toBe(
        "signed_out",
      );
    expect(
      nukoProviderTrouble(ready, "opus", { class: "provider_error", code: "modelNotFound" }),
    ).toBe("model_removed");
  });

  it("counts a model a project's own provider config adds", () => {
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
    expect(nukoProviderTrouble(withProjectModel, "acme-tuned")).toBeNull();
  });

  it("does not call a model removed from a partial list", () => {
    expect(
      nukoProviderTrouble(provider(claude, ["opus"], { modelsIncomplete: true }), "sonnet-4"),
    ).toBeNull();
  });
});

describe("nukoSwitchTarget", () => {
  const failed = { instanceId: claude, model: "opus" };
  const providers = [
    provider(claude, ["opus"], { auth: { status: "unauthenticated" } }),
    provider(codex, ["gpt-6.2-sol", "gpt-6-luna"]),
  ];

  it("prefers the backup, then another provider's default model", () => {
    const backup = { instanceId: codex, model: "gpt-6-luna" };
    expect(nukoSwitchTarget(providers, failed, "signed_out", { backup })).toEqual(backup);
    expect(nukoSwitchTarget(providers, failed, "signed_out")).toEqual({
      instanceId: codex,
      model: "gpt-6.2-sol",
    });
  });

  it("offers the same provider's default model for a removed model", () => {
    const gone = { instanceId: claude, model: "sonnet-4" };
    expect(nukoSwitchTarget([provider(claude, ["opus"])], gone, "model_removed")).toEqual({
      instanceId: claude,
      model: "opus",
    });
  });

  it("lands on a backend that answers when the default backend is signed out", () => {
    const fx = ProviderInstanceId.make("fx");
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
    expect(nukoSwitchTarget([providers[0]!, fxWarning], failed, "signed_out")).toEqual({
      instanceId: fx,
      model: "codex:gpt-5.5",
    });
    // Nothing says the default backend is the signed-out one, so its own model is not refused.
    expect(nukoProviderTrouble(fxWarning, "default")).toBeNull();
    // A remembered or default pick of it still gives way to a backend known to answer.
    const fxDefault = { instanceId: fx, model: "default" };
    expect(
      nukoSwitchTarget([providers[0]!, fxWarning], failed, "signed_out", {
        userDefault: fxDefault,
        lastUsed: () => fxDefault,
      }),
    ).toEqual({ instanceId: fx, model: "codex:gpt-5.5" });
  });

  it("avoids the top-tier default, preferring the last model used there or the user's own", () => {
    const codexWithAstraDefault = provider(codex, ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"]);
    const signedOutClaude = provider(claude, ["opus"], { auth: { status: "unauthenticated" } });
    const pool = [signedOutClaude, codexWithAstraDefault];
    expect(nukoSwitchTarget(pool, failed, "signed_out")).toEqual({
      instanceId: codex,
      model: "gpt-6.2-sol",
    });
    const luna = { instanceId: codex, model: "gpt-6-luna" };
    expect(nukoSwitchTarget(pool, failed, "signed_out", { lastUsed: () => luna })).toEqual(luna);
    const userDefault = { instanceId: codex, model: "gpt-6.2-astra" };
    expect(
      nukoSwitchTarget(pool, failed, "signed_out", { userDefault, lastUsed: () => luna }),
    ).toEqual(userDefault);
  });

  it("skips the refused model and a top-tier-only provider when another offers less", () => {
    const sol = { instanceId: codex, model: "gpt-6.2-sol" };
    const codexWithLuna = provider(codex, ["gpt-6.2-sol", "gpt-6-luna"]);
    expect(nukoSwitchTarget([codexWithLuna], sol, "model_removed")).toEqual({
      instanceId: codex,
      model: "gpt-6-luna",
    });
    const fx = ProviderInstanceId.make("fx");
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

  it("still offers a provider whose warning names no signed-out backend", () => {
    const slowCatalog = provider(codex, ["gpt-6.2-sol"], { status: "warning" });
    expect(nukoSwitchTarget([providers[0]!, slowCatalog], failed, "signed_out")).toEqual({
      instanceId: codex,
      model: "gpt-6.2-sol",
    });
  });

  it("offers nothing when no provider can answer", () => {
    expect(nukoSwitchTarget([providers[0]!], failed, "signed_out")).toBeNull();
  });
});
