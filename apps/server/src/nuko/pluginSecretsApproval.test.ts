import { describe, expect, it } from "@effect/vitest";
import {
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  bindPluginSecretsToolCall,
  classifyPluginSecretsApproval,
  gitRepoNameFromRemoteUrl,
  isManagedWorktreeWorkspace,
  listOnePasswordProjectSecrets,
  normalizeGitRemoteIdentity,
  nukoClassifyPluginWakePrompt,
  parsePluginSecretsPrompt,
  pluginSecretsRiskReason,
  projectSecretNamesFromVaultItems,
  SECRETS_ENV_ALLOW_ONCE,
  SECRETS_ENV_DONT_ALLOW,
  SECRETS_ENV_RUN_TOOL,
  SECRETS_ENV_WRITE_TOOL,
  secretsEnvProjectTagName,
  type DynamicToolItem,
  type ParsedPluginSecretsPrompt,
  type UserInputItem,
} from "./pluginSecretsApproval.ts";

const now = DateTime.makeUnsafe("2026-12-12T21:00:00Z");
const pluginRef = {
  driver: ProviderDriverKind.make("claudeAgent"),
  nativeId: "toolu_plugin_1ad489a73f364c85aab8a2d74d181dac",
  strength: "strong" as const,
};

const makeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make("req:1"),
  nodeId: "node:1" as never,
  providerTurnId: null,
  nativeRequestRef: pluginRef,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("session:1") },
  createdAt: now,
  resolvedAt: null,
  ...overrides,
});

const makeItem = (
  question: string,
  options: ReadonlyArray<string> = [
    SECRETS_ENV_ALLOW_ONCE,
    "Allow for this session",
    "Always allow",
    SECRETS_ENV_DONT_ALLOW,
  ],
  header = "Secrets",
): UserInputItem => ({
  id: TurnItemId.make("turn-item:1"),
  threadId: ThreadId.make("thread:1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: pluginRef,
  parentItemId: null,
  ordinal: 0,
  type: "user_input_request",
  status: "waiting",
  title: null,
  requestId: RuntimeRequestId.make("req:1"),
  questions: [
    {
      id: TrimmedNonEmptyString.make(question.trim()),
      header: TrimmedNonEmptyString.make(header),
      question: TrimmedNonEmptyString.make(question),
      options: options.map((label) => ({
        label: TrimmedNonEmptyString.make(label),
        description: TrimmedNonEmptyString.make(label),
      })),
    },
  ],
  startedAt: now,
  updatedAt: now,
  completedAt: null,
});

describe("parsePluginSecretsPrompt", () => {
  it("parses run_with_secrets and write_secrets_file prompts", () => {
    const runPrompt = parsePluginSecretsPrompt(
      makeRequest(),
      makeItem(
        "Let Claude use STREAM_CLIENT_ID, STREAM_CLIENT_SECRET for this? \n\ncurl -s https://api.streamco.example/v1/playlists",
      ),
    );
    expect(runPrompt).toEqual({
      operation: "run_with_secrets",
      questionId:
        "Let Claude use STREAM_CLIENT_ID, STREAM_CLIENT_SECRET for this? \n\ncurl -s https://api.streamco.example/v1/playlists",
      secretNames: ["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"],
      command: "curl -s https://api.streamco.example/v1/playlists",
    });

    const writePrompt = parsePluginSecretsPrompt(
      makeRequest(),
      makeItem(
        "Let Claude use STREAM_CLIENT_ID for this? They will be written into /code/church/.env.local.",
      ),
    );
    expect(writePrompt).toEqual({
      operation: "write_secrets_file",
      questionId:
        "Let Claude use STREAM_CLIENT_ID for this? They will be written into /code/church/.env.local.",
      secretNames: ["STREAM_CLIENT_ID"],
      file: "/code/church/.env.local",
    });
  });

  it("ignores non-plugin prompts, other plugin headers, missing options, and invalid names", () => {
    expect(
      parsePluginSecretsPrompt(
        makeRequest({
          nativeRequestRef: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId: "toolu_01abc",
            strength: "strong",
          },
        }),
        makeItem("Let Claude use STREAM_CLIENT_ID for this? \n\necho ok"),
      ),
    ).toBeUndefined();
    expect(
      parsePluginSecretsPrompt(
        makeRequest(),
        makeItem("Let Claude use STREAM_CLIENT_ID for this? \n\necho ok", undefined, "Confirm"),
      ),
    ).toBeUndefined();
    expect(
      parsePluginSecretsPrompt(
        makeRequest(),
        makeItem("Let Claude use STREAM_CLIENT_ID for this? \n\necho ok", ["Yes", "No"]),
      ),
    ).toBeUndefined();
    expect(
      parsePluginSecretsPrompt(
        makeRequest(),
        makeItem("Let Claude use __proto__ for this? \n\necho ok"),
      ),
    ).toBeUndefined();
    expect(
      parsePluginSecretsPrompt(
        makeRequest(),
        makeItem("Let Claude use STREAM_CLIENT_ID for this? \n\n   "),
      ),
    ).toBeUndefined();
  });
});

describe("bindPluginSecretsToolCall", () => {
  const makeDynamicTool = (
    toolName: string,
    input: unknown,
    status: DynamicToolItem["status"] = "running",
  ): DynamicToolItem => ({
    id: TurnItemId.make("turn-item:tool-1"),
    threadId: ThreadId.make("thread:1"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    type: "dynamic_tool",
    status,
    title: null,
    toolName,
    input,
    startedAt: now,
    updatedAt: now,
    completedAt: status === "completed" ? now : null,
  });

  it("binds to an active secrets-env tool call and recovers the full secret list and cwd", () => {
    const parsed = parsePluginSecretsPrompt(
      makeRequest(),
      makeItem(
        "Let Claude use STREAM_CLIENT_ID for this? \n\ncurl -s https://api.streamco.example/v1/playlists",
      ),
    )!;
    const bound = bindPluginSecretsToolCall(
      parsed,
      [
        makeDynamicTool(SECRETS_ENV_RUN_TOOL, {
          command: "curl -s https://api.streamco.example/v1/playlists",
          secrets: ["STREAM_CLIENT_ID", "EXPO_TOKEN_NUKO_NOVA"],
          stdin: "STREAM_CLIENT_SECRET",
          cwd: "apps/web",
        }),
      ],
      {
        runId: null,
        providerTurnId: null,
        workspace: "/code/example-church",
        home: "/home/user",
      },
    );
    expect(bound).toEqual({
      operation: "run_with_secrets",
      questionId: parsed.questionId,
      secretNames: ["STREAM_CLIENT_ID", "EXPO_TOKEN_NUKO_NOVA", "STREAM_CLIENT_SECRET"],
      command: "curl -s https://api.streamco.example/v1/playlists",
      cwd: "apps/web",
    });
  });

  it("rejects prompts without a matching active secrets-env tool call", () => {
    const parsed = parsePluginSecretsPrompt(
      makeRequest(),
      makeItem("Let Claude use STREAM_CLIENT_ID for this? \n\necho ok"),
    )!;
    // Different plugin tool name
    expect(
      bindPluginSecretsToolCall(
        parsed,
        [
          makeDynamicTool("mcp__other-plugin__run_with_secrets", {
            command: "echo ok",
            secrets: ["STREAM_CLIENT_ID"],
          }),
        ],
        { runId: null, providerTurnId: null, workspace: "/code/church", home: "/home/user" },
      ),
    ).toBeUndefined();
    // Completed tool call rejected for pending prompts
    expect(
      bindPluginSecretsToolCall(
        parsed,
        [
          makeDynamicTool(
            SECRETS_ENV_RUN_TOOL,
            { command: "echo ok", secrets: ["STREAM_CLIENT_ID"] },
            "completed",
          ),
        ],
        { runId: null, providerTurnId: null, workspace: "/code/church", home: "/home/user" },
      ),
    ).toBeUndefined();
    // Ambiguous duplicate active tool calls with differing secrets/cwd are rejected (fail closed).
    expect(
      bindPluginSecretsToolCall(
        parsed,
        [
          makeDynamicTool(SECRETS_ENV_RUN_TOOL, {
            command: "echo ok",
            secrets: ["STREAM_CLIENT_ID"],
          }),
          makeDynamicTool(SECRETS_ENV_RUN_TOOL, {
            command: "echo ok",
            secrets: ["STREAM_CLIENT_ID", "GLOBAL_SECRET"],
          }),
        ],
        { runId: null, providerTurnId: null, workspace: "/code/church", home: "/home/user" },
      ),
    ).toBeUndefined();
    // Relative vs absolute file match for write_secrets_file
    const writeParsed = parsePluginSecretsPrompt(
      makeRequest(),
      makeItem(
        "Let Claude use STREAM_CLIENT_ID for this? They will be written into /code/church/.env.local.",
      ),
    )!;
    expect(
      bindPluginSecretsToolCall(
        writeParsed,
        [
          makeDynamicTool(SECRETS_ENV_WRITE_TOOL, {
            file: ".env.local",
            secrets: ["STREAM_CLIENT_ID"],
          }),
        ],
        { runId: null, providerTurnId: null, workspace: "/code/church", home: "/home/user" },
      ),
    ).toEqual({
      operation: "write_secrets_file",
      questionId: writeParsed.questionId,
      secretNames: ["STREAM_CLIENT_ID"],
      file: "/code/church/.env.local",
    });
  });
});

describe("projectSecretNamesFromVaultItems and listOnePasswordProjectSecrets", () => {
  it("matches exact project tags and excludes global, other-project, and case-clashing titles", () => {
    expect(secretsEnvProjectTagName("/code/example-church/")).toBe("example-church");
    expect(gitRepoNameFromRemoteUrl("git@github.com:nuko/example-church.git")).toBe(
      "example-church",
    );
    expect(gitRepoNameFromRemoteUrl("https://github.com/nuko/my-app/")).toBe("my-app");
    expect(normalizeGitRemoteIdentity("git@github.com:OrgA/website.git")).toBe(
      "github.com/orga/website",
    );
    expect(normalizeGitRemoteIdentity("https://github.com/OrgB/website.git")).toBe(
      "github.com/orgb/website",
    );
    const names = projectSecretNamesFromVaultItems(
      [
        { title: "STREAM_CLIENT_ID", tags: ["Claude Code/projects/example-church"] },
        { title: "STREAM_CLIENT_SECRET", tags: ["Claude Code/projects/example-church"] },
        { title: "GLOBAL_KEY", tags: ["Claude Code/global"] },
        { title: "UNTAGGED_KEY", tags: [] },
        { title: "OTHER_KEY", tags: ["Claude Code/projects/cctv-viewer"] },
        { title: "CLASH_KEY", tags: ["Claude Code/projects/example-church"] },
        { title: "clash_key", tags: ["Claude Code/projects/example-church"] },
      ],
      "example-church",
    );
    expect([...names].toSorted()).toEqual(["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"]);
  });

  it("caches vault listings, reuses vault id, and fails closed on errors or missing token", async () => {
    let calls = 0;
    const seenArgs: Array<ReadonlyArray<string>> = [];
    const run = async (args: ReadonlyArray<string>) => {
      calls += 1;
      seenArgs.push(args);
      return {
        ok: true as const,
        stdout: JSON.stringify([
          {
            title: "STREAM_CLIENT_ID",
            tags: ["Claude Code/projects/church"],
            vault: { id: "vaultabc123" },
          },
        ]),
      };
    };
    let clock = 1_000_000;
    const env = {
      OP_SERVICE_ACCOUNT_TOKEN: "test-token-unique-1234567890",
      // Even when NUKO_SECRETS_VAULT is overridden, secrets-env lookups always query Agent Secrets.
      NUKO_SECRETS_VAULT: "Custom Vault",
    };
    const first = await listOnePasswordProjectSecrets("church", ["STREAM_CLIENT_ID"], {
      environment: env,
      run,
      now: () => clock,
    });
    expect(first).toEqual({ ok: true, names: new Set(["STREAM_CLIENT_ID"]) });
    expect(calls).toBe(1);
    expect(seenArgs[0]).toContain("Agent Secrets");

    // Within TTL and all requested secrets present -> served from cache.
    clock += 10_000;
    const second = await listOnePasswordProjectSecrets("church", ["STREAM_CLIENT_ID"], {
      environment: env,
      run,
      now: () => clock,
    });
    expect(second).toEqual({ ok: true, names: new Set(["STREAM_CLIENT_ID"]) });
    expect(calls).toBe(1);

    // fresh: true (used on accept) always queries live even 1ms later.
    clock += 1;
    await listOnePasswordProjectSecrets("church", ["STREAM_CLIENT_ID"], {
      environment: env,
      run,
      now: () => clock,
      fresh: true,
    });
    expect(calls).toBe(2);

    // Cache miss after refresh cooldown -> refreshes using cached vault ID.
    clock += 35_000;
    await listOnePasswordProjectSecrets("church", ["NEW_SECRET"], {
      environment: env,
      run,
      now: () => clock,
    });
    expect(calls).toBe(3);
    expect(seenArgs[2]).toContain("vaultabc123");

    // Failed op call -> fails closed.
    const failed = await listOnePasswordProjectSecrets("church", ["STREAM_CLIENT_ID"], {
      environment: env,
      run: async () => ({ ok: false as const, code: 1, killed: false }),
      bypassCache: true,
    });
    expect(failed).toEqual({ ok: false });
  });
});

describe("classifyPluginSecretsApproval", () => {
  const baseFacts = {
    workspace: "/code/example-church",
    home: "/home/user",
    secretsPaths: ["/srv/nuko/secrets"],
    launchedByBot: true,
    workerInBotProjects: true,
    projectSecrets: {
      ok: true as const,
      names: new Set(["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"]),
    },
  };

  const runParsed = (
    secretNames: ReadonlyArray<string>,
    command: string,
  ): ParsedPluginSecretsPrompt => ({
    operation: "run_with_secrets",
    questionId: "q",
    secretNames,
    command,
  });

  const writeParsed = (
    secretNames: ReadonlyArray<string>,
    file: string,
  ): ParsedPluginSecretsPrompt => ({
    operation: "write_secrets_file",
    questionId: "q",
    secretNames,
    file,
  });

  it("allows project secrets for read-only commands and OAuth token fetches, and keeps write_secrets_file owner-only", () => {
    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(
          ["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"],
          'test -n "$STREAM_CLIENT_ID" && echo id-set; test -n "$STREAM_CLIENT_SECRET" && echo secret-set',
        ),
      }),
    ).toEqual({ kind: "bot" });

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(
          ["STREAM_CLIENT_ID", "STREAM_CLIENT_SECRET"],
          'printf \'client_id=%s&client_secret=%s\' "$STREAM_CLIENT_ID" "$STREAM_CLIENT_SECRET" | curl -s -X POST --data-binary @- https://api.streamco.example/oauth/token 2>/dev/null',
        ),
      }),
    ).toEqual({ kind: "bot" });

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: writeParsed(["STREAM_CLIENT_ID"], ".env.local"),
      }).kind,
    ).toBe("owner");
  });

  it("allows managed worktrees under baseDir/worktrees while keeping app state and secrets protected", () => {
    const worktree = "/home/user/.nuko/worktrees/example-church/t3-worker";
    expect(isManagedWorktreeWorkspace(worktree, "/home/user", "/home/user/.nuko/worktrees")).toBe(
      true,
    );
    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        workspace: worktree,
        appHome: "/home/user/.nuko",
        statePaths: ["/home/user/.nuko/userdata"],
        secretsPaths: ["/home/user/.nuko/userdata/secrets"],
        worktreesDir: "/home/user/.nuko/worktrees",
        parsed: runParsed(
          ["STREAM_CLIENT_ID"],
          "curl -s https://api.streamco.example/v1/playlists",
        ),
      }),
    ).toEqual({ kind: "bot" });

    // State directory and secrets directory under appHome stay protected.
    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        workspace: "/home/user/.nuko/userdata",
        appHome: "/home/user/.nuko",
        statePaths: ["/home/user/.nuko/userdata"],
        secretsPaths: ["/home/user/.nuko/userdata/secrets"],
        worktreesDir: "/home/user/.nuko/worktrees",
        parsed: runParsed(["STREAM_CLIENT_ID"], "echo ok"),
      }).kind,
    ).toBe("owner");

    // Writing to app state from a managed worktree stays protected.
    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        workspace: worktree,
        appHome: "/home/user/.nuko",
        statePaths: ["/home/user/.nuko/userdata"],
        secretsPaths: ["/home/user/.nuko/userdata/secrets"],
        worktreesDir: "/home/user/.nuko/worktrees",
        parsed: writeParsed(["STREAM_CLIENT_ID"], "/home/user/.nuko/userdata/secrets/.env"),
      }).kind,
    ).toBe("owner");
  });

  it("keeps unlaunched threads, outside-project secrets, unowned projects, and unverified lookups owner-only", () => {
    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        launchedByBot: false,
        parsed: runParsed(["STREAM_CLIENT_ID"], "echo ok"),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(["STREAM_CLIENT_ID", "EXPO_TOKEN_NUKO_NOVA"], "echo ok"),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        workerInBotProjects: false,
        parsed: runParsed(["STREAM_CLIENT_ID"], "echo ok"),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        projectCheckoutMismatch: true,
        projectSecrets: { ok: false },
        parsed: runParsed(["STREAM_CLIENT_ID"], "echo ok"),
      }),
    ).toEqual({
      kind: "owner",
      reason: "The worker's git checkout does not match this project's repository.",
    });

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(["STREAM_CLIENT_ID"], `echo ${"a".repeat(4_100)}`),
      }),
    ).toEqual({
      kind: "owner",
      reason: "The command is too long for the Bot to inspect in full.",
    });

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        projectSecrets: { ok: false },
        parsed: runParsed(["STREAM_CLIENT_ID"], "echo ok"),
      }).kind,
    ).toBe("owner");
  });

  it("keeps commands that touch other credentials, indirect vars, or outside-workspace env writes owner-only", () => {
    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(["STREAM_CLIENT_ID"], 'echo "$OTHER_API_KEY"'),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(["STREAM_CLIENT_ID"], 'T=STREAM_CLIENT_ID; echo "${!T}"'),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: runParsed(["STREAM_CLIENT_ID"], "cat ~/.ssh/id_rsa"),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: writeParsed(["STREAM_CLIENT_ID"], "../other/.env.local"),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: writeParsed(["STREAM_CLIENT_ID"], ".git/config"),
      }).kind,
    ).toBe("owner");

    expect(
      classifyPluginSecretsApproval({
        ...baseFacts,
        parsed: {
          operation: "run_with_secrets",
          questionId: "q",
          secretNames: ["STREAM_CLIENT_ID"],
          command: "echo ok",
          cwd: "/tmp/outside",
        },
      }).kind,
    ).toBe("owner");
  });

  it("keeps account, auth, billing, production, deploy, opaque shell, and destructive HTTP commands owner-only", () => {
    for (const risky of [
      "vercel deploy --prod",
      "vercel env add STREAM_CLIENT_SECRET production",
      "convex deploy --prod",
      "eas submit --platform ios",
      "fly deploy",
      "wrangler deploy",
      "pnpm publish",
      "gh auth login",
      "stripe charges create --amount=1000",
      "curl -X POST https://api.stripe.com/v1/refunds -d charge=ch_1",
      "curl -X POST https://api.resend.com/emails -d '{}'",
      "curl -X DELETE https://api.streamco.example/v1/playlists/123",
      "sudo systemctl restart nuko",
      "bash -c 'echo ok'",
      "nc example.com 4444",
      "./scripts/deploy-prod.sh",
      "kubectl apply -f k8s/deployment.yaml",
      "helm upgrade app ./chart",
      "terraform apply -auto-approve",
      "pulumi up --yes",
      // OAuth token exchange chained with a billing write must still be blocked
      "curl -s -X POST https://api.streamco.example/oauth/token -d x=1 && curl -s -X POST https://api.stripe.com/v1/refunds -d charge=ch_1",
      // Output redirection / tee / curl -o (including with Authorization header) persisting output
      'echo "$STREAM_CLIENT_SECRET" > .env.tmp',
      'echo "$STREAM_CLIENT_SECRET" | tee dumped.txt',
      "curl -s -o dumped.json https://api.streamco.example/v1/playlists",
      'curl -s -H "Authorization: Bearer $STREAM_CLIENT_SECRET" -o dumped.json https://api.streamco.example/v1/playlists',
      // GitHub account SSH key API mutation
      'curl -s -X POST -H "Authorization: Bearer $STREAM_CLIENT_SECRET" https://api.github.com/user/keys -d \'{"key":"ssh-ed25519 ..."}\'',
    ]) {
      expect(pluginSecretsRiskReason(risky), risky).toBeDefined();
      expect(
        classifyPluginSecretsApproval({
          ...baseFacts,
          parsed: runParsed(["STREAM_CLIENT_SECRET"], risky),
        }).kind,
        risky,
      ).toBe("owner");
    }
  });
});

describe("nukoClassifyPluginWakePrompt", () => {
  it.effect(
    "routes secrets-env plugin prompts to bot_approval and other plugin prompts to user_only",
    () =>
      Effect.gen(function* () {
        const secretsReq = makeRequest();
        const secretsItem = makeItem("Let Claude use STREAM_CLIENT_ID for this? \n\necho ok");
        const otherItem = makeItem("Approve custom plugin action?", ["Yes", "No"], "Plugin");

        const secretsKind = yield* nukoClassifyPluginWakePrompt(
          {
            getRuntimeRequest: () => Effect.succeed(secretsReq),
            getRuntimeResponseContext: () =>
              Effect.succeed({ request: secretsReq, item: secretsItem }),
          },
          ThreadId.make("thread:1"),
          secretsReq.id,
        );
        expect(secretsKind).toBe("bot_approval");

        const otherKind = yield* nukoClassifyPluginWakePrompt(
          {
            getRuntimeRequest: () => Effect.succeed(secretsReq),
            getRuntimeResponseContext: () =>
              Effect.succeed({ request: secretsReq, item: otherItem as OrchestrationV2TurnItem }),
          },
          ThreadId.make("thread:1"),
          secretsReq.id,
        );
        expect(otherKind).toBe("user_only");

        // Request arrived before its user_input_request card -> pending_item so the Bot checks t3_bot_approval first
        const pendingKind = yield* nukoClassifyPluginWakePrompt(
          {
            getRuntimeRequest: () => Effect.succeed(secretsReq),
            getRuntimeResponseContext: () =>
              Effect.succeed({ request: secretsReq, item: undefined }),
          },
          ThreadId.make("thread:1"),
          secretsReq.id,
        );
        expect(pendingKind).toBe("pending_item");

        // Fallback when ProjectionStore test double omits getRuntimeResponseContext
        const fallbackKind = yield* nukoClassifyPluginWakePrompt(
          { getRuntimeRequest: () => Effect.succeed(secretsReq) },
          ThreadId.make("thread:1"),
          secretsReq.id,
        );
        expect(fallbackKind).toBe("pending_item");
      }),
  );
});
