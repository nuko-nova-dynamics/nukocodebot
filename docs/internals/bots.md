# Bots

A Bot is a coordinator thread created with `botConfig` (`thread.create`). There is deliberately no built-in, environment-wide Bot: a chief Bot is just a Bot with instructions and a reporting chain. User guide: [Bots](../user/bots.md).

## Core invariants

- **Lifecycle:** A thread never converts to or from a Bot in place (`BotService.start` creates a new Bot with a `full_thread_summary` handoff and groups the source under it). Archiving is the way out (returns workers to top level and stops wakes); unarchiving takes them back. Auto-settle skips Bots.
- **Scratch project & home project:** Every Bot lives in the "No project" scratch project. Nuko's optional `botConfig.homeProject` only changes the turn working directory (`nuko/botHome.ts`) and drops sessions whenever the home or its tracked folders change (`nuko/botHomeMoves.ts`).
- **Instructions:** Delivered via provider session instructions (`apps/server/src/nuko/botRules.ts` / `apps/server/src/bots/botInstructions.ts`), not workspace `CLAUDE.md`/`AGENTS.md` files, so every provider sees current instructions without leaking them into forks or delegated workers.
- **Skills, MCP & tools (`nuko/botTools/`):** `botConfig.tools` stores names only, resolved on the running machine without mutating `~/.agents/skills` or provider configs. Never pass `--strict-mcp-config` by default (it drops machine/user servers); use it only when a home project's `.mcp.json` cannot be read. OpenCode carries skills via Nuko (`nukoCarriedSkillsNote` + `t3_bot_skill`) because its shared service would leak extra skill dirs across sessions. Writers must send incremental `toolsChange` patches (never overwrite the full set from a stale read).
- **Worker tool grants:** Workers receive only explicit `botTools` grants in `nuko_worker_grants` (re-checked at session start), never via thread grouping — regrouping must never grant a worker a Bot's accounts.
- **Nuko schema & routines:** Nuko tables (`nuko_*`) use `CREATE TABLE IF NOT EXISTS` outside upstream numbered migrations so catch-up never collides on migration numbers. Routine rate approvals store normalized rate classes (`interval:<ms>` / `webhook:<ms>`), never raw schedule strings that could contain webhook secrets.

## Trust boundaries & chat visibility

- **Chat vs private wakes:** Only user messages and agent messages (`isBotChatMessage`) answer in the chat; wake and scheduled-task turns are private and reach the user only via `send_to_user`. Unread state and notifications key off `botConfig.messagedAt`, not run completion.
- **Proposals & question cards:** Instruction proposals and undoable memory saves are decided exclusively by client RPCs so a Bot cannot self-approve. Once a user answer to `t3_bot_ask` is queued, neither the orchestrator nor `t3_queue` may edit its text because Bots treat user messages as approvals.
- **Sender attestation:** `t3_bot_message` stamps `createdBy: "agent"` and `senderThreadId`/`linkedSender`; `nukoIsOwnerMessage` rejects any message with a sender thread. `@Bot` mentions are sent by the user's client directly so user attestation does not depend on link forwarding.
- **MCP authorization & goals:** Bot tools and `t3_workflow` are scoped to `bot` credentials (discovered only by Bots) and every handler re-checks `BotService.isBot`. Goal `setBy` (`julio` vs `bot`) prevents non-owner turns (which may be steered by workers or web content) from mutating the owner's goals beyond marking them complete (`botGoalsTool.ts`).
- **Wakes & standby policy:** `MilestoneHub` wakes are local-only; worker ends are staged transactionally in `nuko_worker_held_ends` so restarts do not drop wakes. For standby failover (`nuko/standby/`), home never waits for standby; on partition where both answer, preserve both exchanges (`Answered on standby`) rather than merging. Clock routines on standby remain intentionally unbuilt.
