import type * as Tool from "effect/ai/Tool";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { botSessionInstructions } from "../bots/botInstructions.ts";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { BotToolkit } from "../mcp/toolkits/bot/tools.ts";
import { CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES } from "../provider/CodexDeveloperInstructions.ts";
import { NUKO_BOT_RULES } from "./botRules.ts";
import { NukoMaintenanceToolkit } from "./maintenanceStatus.ts";
import { BotMemoryToolkit } from "./memory/tools.ts";
import { setNukoOwner } from "./owner.ts";
import { RoutineToolkit } from "./routines/tools.ts";
import { nukoCodexRuleEntries } from "./sessionRules.ts";

// Headroom above the current registered surface so accidental prompt or schema bloat trips CI
// without breaking small incremental additions (such as one or two new Bot tools).
const MAX_SINGLE_TOOL_DESCRIPTION_CHARS = 1_600;
const MAX_TOTAL_TOOL_DESCRIPTION_CHARS = 29_000;
const MAX_TOTAL_ADVERTISED_SCHEMA_CHARS = 92_000;
// Applies to the longer, 1Password variant too. Codex's hard limit is per rule chunk, checked below.
const MAX_SESSION_INSTRUCTIONS_CHARS = 16_200;

// t3_box_* tools (the instabox switch) are offered to every thread, not only Bots.
const TOOL_NAME_PATTERN = /^t3_(?:bot|peer|box)_[a-z0-9_]+$/u;

const VOLATILE_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  { label: "ISO calendar date", regex: /\b20\d{2}-\d{2}-\d{2}\b/u },
  { label: "clock timestamp", regex: /\b\d{2}:\d{2}:\d{2}\b/u },
  { label: "Unix epoch timestamp", regex: /\b1[6-9]\d{8,11}\b/u },
  {
    label: "UUID",
    regex: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu,
  },
];

const collectRegisteredBotTools = (): ReadonlyArray<Tool.Any> => [
  ...Object.values(BotToolkit.tools),
  ...Object.values(RoutineToolkit.tools),
  ...Object.values(BotMemoryToolkit.tools),
  ...Object.values(NukoMaintenanceToolkit.tools),
];

describe("Nuko prompt and tool surface guard", () => {
  // Budgets are measured on Alex's render; owner names vary in length.
  beforeEach(() => setNukoOwner({ name: "Alex", pronouns: "he" }));

  it("keeps all registered Bot MCP tools unique, named consistently, and within description and schema budgets", () => {
    const tools = collectRegisteredBotTools();
    expect(tools.length).toBeGreaterThan(30);

    const byName = new Map<string, Tool.Any>();
    let totalDescriptionChars = 0;
    let totalSchemaChars = 0;

    for (const tool of tools) {
      expect(byName.has(tool.name), `duplicate Bot tool ${tool.name}`).toBe(false);
      byName.set(tool.name, tool);
      expect(TOOL_NAME_PATTERN.test(tool.name), `unexpected tool name ${tool.name}`).toBe(true);

      const description = tool.description?.trim() ?? "";
      expect(description.length, `empty description on ${tool.name}`).toBeGreaterThan(0);
      expect(
        description.length,
        `description on ${tool.name} exceeded ${MAX_SINGLE_TOOL_DESCRIPTION_CHARS} chars`,
      ).toBeLessThanOrEqual(MAX_SINGLE_TOOL_DESCRIPTION_CHARS);
      totalDescriptionChars += description.length;

      const advertised = advertisedJsonSchema(tool);
      const serialized = JSON.stringify(advertised);
      expect(serialized.length, `empty schema on ${tool.name}`).toBeGreaterThan(2);
      totalSchemaChars += serialized.length;
    }

    // Core base BotToolkit, maintenance, and active-goal schema properties must stay registered.
    expect(byName.has("t3_bot_memory_read")).toBe(true);
    expect(byName.has("t3_bot_nuko_status")).toBe(true);
    const goalsTool = byName.get("t3_bot_goals_update");
    expect(goalsTool).toBeDefined();
    const goalsSchema = advertisedJsonSchema(goalsTool!);
    const goalsProperties =
      typeof goalsSchema === "object" && goalsSchema !== null && "properties" in goalsSchema
        ? (goalsSchema.properties as Record<string, unknown>)
        : {};
    for (const field of ["criteria", "verifyCommand", "cadence", "waitingOn"]) {
      expect(field in goalsProperties, `missing advertised goal parameter ${field}`).toBe(true);
    }

    expect(
      totalDescriptionChars,
      `aggregate Bot tool descriptions (${totalDescriptionChars} chars) exceeded ${MAX_TOTAL_TOOL_DESCRIPTION_CHARS}`,
    ).toBeLessThanOrEqual(MAX_TOTAL_TOOL_DESCRIPTION_CHARS);
    expect(
      totalSchemaChars,
      `aggregate advertised Bot tool schemas (${totalSchemaChars} chars) exceeded ${MAX_TOTAL_ADVERTISED_SCHEMA_CHARS}`,
    ).toBeLessThanOrEqual(MAX_TOTAL_ADVERTISED_SCHEMA_CHARS);

    // NUKO_BOT_RULES must only name registered Bot tools so an upstream rename cannot leave a dead name.
    const namedInRules = new Set(NUKO_BOT_RULES.match(/t3_bot_[a-z_]+/gu));
    expect([...namedInRules].filter((name) => !byName.has(name))).toEqual([]);
  });

  afterEach(() => vi.unstubAllEnvs());

  // The rules add a 1Password line when the host has a token, so check both variants on any host.
  it.each([
    { variant: "without 1Password", token: "" },
    { variant: "with 1Password", token: "op-test-token" },
  ])(
    "keeps botSessionInstructions $variant deterministic, cache-stable, and within Codex chunk limits",
    ({ token }) => {
      vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", token);
      const first = botSessionInstructions();
      const second = botSessionInstructions();
      expect(first).toBe(second);
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThanOrEqual(MAX_SESSION_INSTRUCTIONS_CHARS);

      for (const { label, regex } of VOLATILE_PATTERNS) {
        expect(
          regex.test(first),
          `botSessionInstructions must not embed volatile ${label} (busts prompt cache)`,
        ).toBe(false);
      }

      const entries = nukoCodexRuleEntries(first);
      const values = Object.values(entries).map((entry) => entry.value);
      expect(values.length).toBeGreaterThan(0);
      for (const [key, entry] of Object.entries(entries)) {
        const bytes = Buffer.byteLength(entry.value, "utf8");
        expect(
          bytes,
          `Codex rule entry ${key} (${bytes} bytes) exceeds ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}`,
        ).toBeLessThanOrEqual(CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES);
      }
      expect(values.join("\n")).toBe(first);
    },
  );
});
