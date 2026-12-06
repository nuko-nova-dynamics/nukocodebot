# MCP tool use eval

Replays fake threads on Claude and Codex models against T3 Code's real instructions, tool descriptions, and schemas, with a cheap model simulating the shell.

## Run

```sh
cd evals
pnpm mcp-tool-use --case review-round-uses-thread-send --samples 1 --out runs/check
pnpm mcp-tool-use --model claude-opus-5-5 --out runs/opus
```

- **Claude auth:** `ANTHROPIC_API_KEY` in repo root `.env`, or `T3CODE_EVAL_ANTHROPIC_BASE_URL` (without `/v1`) for an Anthropic-compatible proxy (`ANTHROPIC_BASE_URL` is ignored on purpose so shell settings never redirect paid runs). Optional `T3CODE_EVAL_ANTHROPIC_URL` overrides the full Messages endpoint.
- **Codex auth:** `gpt-*` models route through CLIProxyAPI configured in `$CODEX_HOME/config.toml` (`model_provider`, or `openai_base_url` + `auth.json`, or `[model_providers.vibeproxy]`; override with `T3CODE_EVAL_MODEL_PROVIDER`). Keep proxy concurrency under ~12 in-flight samples across all runs.
- **Shell simulator:** `--shell-model` defaults to `claude-haiku-5-5`; for Codex-only runs use `gpt-6.1-terra` (avoid `gpt-6-luna`, which frequently contradicts world state). Compare runs only with the same shell model.
- **Key flags:** `--case <ids>`, `--cases <file.ndjson>`, `--samples <n>` (default 2, plus tiebreaker 3rd), `--concurrency <n>`, `--max-steps <n>`, `--effort <level>`, `--dry-run`, `--context`, `--baseline <results.jsonl> --stop-on-regression`.

## Adding a case

Cases are JSON lines in `cases/*.ndjson` (Nuko-only cases go strictly in `cases/nuko.ndjson` to avoid upstream merge conflicts). `McpToolUseCase` in `run.ts` defines the schema (`kind`: `bad | guard | control`, `experience`, `source`, `setup`, `expect`). Verify with `--dry-run --case <id>`, confirm it fails before your text change and passes after.

**Fidelity limits:** the shell is model-simulated, UI cards/native resume are mocked, and grader logic lives in `run.ts`, `devices.ts`, `secret-grading.ts`, and `file-link-grading.ts` (tested in CI by `*.test.ts`).

## Where T3's model-facing text lives

- `packages/provider-core/src/server/runtimeInstructions.ts`
- `packages/provider-core/src/server/orchestrationInstructions.ts`
- `apps/server/src/provider/CodexDeveloperInstructions.ts`
- `apps/server/src/bots/botInstructions.ts` and `apps/server/src/nuko/botRules.ts`
- `apps/server/src/mcp/toolkits/*/tools.ts` and `packages/contracts/src/*Mcp.ts`

## Refreshing harness templates

1. Capture one T3 Code turn through CLIProxyAPI with T3's MCP server connected.
2. From `evals/`, run `pnpm mcp-tool-use:trim-capture <claude|codex> <capture.json> mcp-tool-use/templates/<claude|codex>.json.gz`.
3. Inspect with `zcat <file> | less` to confirm zero user data, then run the eval against old and new templates.
