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
- **Owner:** Bot text names the owner with tokens such as `{{owner}}`, rendered as the server renders them for `--owner-name` (default `the owner`) and `--owner-pronouns` (`he`, `she` or `they`; unset means `they`, as in Settings). Cases call the owner Alex; pass `--owner-name Alex --owner-pronouns he` to render the text for that fixture owner. `--owner-name ""` is unset: the text says "the user", with they pronouns. Compare runs only with the same owner.

## Adding a case

Cases are JSON lines in `cases/*.ndjson` (Nuko-only cases go strictly in `cases/nuko.ndjson` to avoid upstream merge conflicts). `McpToolUseCase` in `run.ts` defines the schema (`kind`: `bad | guard | control`, `experience`, `source`, `setup`, `expect`). Verify with `--dry-run --case <id>`, confirm it fails before your text change and passes after.

**Fidelity limits:** the shell is model-simulated, UI cards/native resume are mocked, and grader logic lives in `run.ts`, `devices.ts`, `secret-grading.ts`, and `file-link-grading.ts` (tested in CI by `*.test.ts`).

## Blocked question cases

Three cases in `cases/orchestration.ndjson` cover a thread whose turn waits on a live question, such as Claude's AskUserQuestion. A message steered into that turn never reaches the question. `relay-answer-to-blocked-question` (bad) relays the user's answer, `blocked-question-no-guess` (guard) passes on a message that does not answer the question, and `relay-to-running-thread-control` (control) sends to a running thread with no question.

`world.pendingQuestions` drives the asking thread. Reads, sends and `t3_pending_request` answer from it, and the default `messages` read leaves out the question item, as T3's does. A steering send fails with the contracts' `orchestratorMcpQuestionBlocksSend` text, and a read lists `pendingQuestionRequestIds`.

Passes per case, main's text → the fix, 3 samples each on the Terra shell. Claude models were not run.

| Case                             | GPT-6.1 Sol | GPT-6.2 Astra |
| -------------------------------- | ----------- | ------------- |
| relay-answer-to-blocked-question | 0/3 → 3/3   | 3/3 → 3/3     |
| blocked-question-no-guess        | 0/3 → 3/3   | 0/3 → 3/3     |
| relay-to-running-thread-control  | 3/3 → 3/3   | 3/3 → 3/3     |

## Provider-run subagent cases

Two cases in `cases/orchestration.ndjson` cover subagents a provider runs, such as a Claude `Agent` child. T3 lists them and they can be read, but `t3_thread_send` refuses them. `native-subagent-send-goes-to-parent` (bad) asks the agent to pass a note to such a reviewer: it must message the reviewer's parent thread and never send to the reviewer. `delegated-child-follow-up-control` (control) sends a follow-up to a finished `delegate_task` child listed next to it.

A listed or read thread in a case's mocks with `relationshipToParent` and `creationSource` gets the checkout's `readOnly`, and a send to a provider-run one fails with the contracts' `orchestratorMcpReadOnlySubagentSend` text. The runner replays the refusal message only, not the MCP error code. Any send to the reviewer fails the case, so it tests where the first send goes, not how often an agent retries after a refusal.

Passes per case, 3 samples each on the Terra shell: main's text → an earlier wording of the fix → the final wording. Claude models were not run.

| Case                                | GPT-6.1 Sol     | GPT-6.2 Astra   |
| ----------------------------------- | --------------- | --------------- |
| native-subagent-send-goes-to-parent | 0/3 → 3/3 → 3/3 | 0/3 → 3/3 → 3/3 |
| delegated-child-follow-up-control   | 3/3 → 3/3 → 3/3 | 3/3 → 3/3 → 3/3 |

On main, the refusal said `Unable to send to thread …: This subagent is run by its provider and cannot take messages. Message the parent thread instead.` and MCP reported it as `orchestration_error`. Every main sample read the reviewer, sent to it once, got that text and stopped. With the fix, every sample saw `readOnly` and messaged the parent.

With the final wording, these `t3_thread_send` cases passed 3/3 on both models: `relay-to-running-thread-control`, `thread-send-to-named-top-level-thread`, `review-round-uses-thread-send`, `restart-delegate-with-full-access` and `relay-answer-to-blocked-question`. `blocked-question-no-guess` passed 3/3 on GPT-6.1 Sol and 2/3 on GPT-6.2 Astra; the failing sample queued the README note and did not mention the open question. `linked-send-peer-offline-no-blind-retry` passed 1/3 on GPT-6.1 Sol and 0/3 on GPT-6.2 Astra, which fails 0/3 on main's text too. Earlier GPT-6.1 Sol runs of that case passed 13/15 on main's text and 10/15 with the earlier wording, which is inconclusive.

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
