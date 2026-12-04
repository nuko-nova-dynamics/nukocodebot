# Bots

A Bot is a coordinator thread: it delegates work to worker threads, keeps memory, and is woken when
its workers or what it watches reaches a milestone. User guide: [Bots](../user/bots.md).

There is deliberately no built-in, environment-wide Bot. A Bot whose instructions make it a chief of
staff does that job without a guarded folder, a settings-owned grant or a lifecycle of its own.

## One primitive

- A thread is a Bot when it was created with `botConfig` (`thread.create`). Nothing turns an
  existing thread into one or back: **Start a Bot from this thread**
  ([`BotService.start`](../../apps/server/src/bots/BotService.ts)) launches a new Bot seeded with a
  `full_thread_summary` handoff of the source and groups the source (and any workers it led) under it;
  `BotService.create` starts one from a name and instructions, which seed `preferences.md`. The way
  out is archiving the Bot: clients then list its workers at the top level again (`groupThreads`),
  and the server stops waking it. Unarchiving takes the workers back. Settling does neither, and
  auto-settle skips Bots, so a quiet Bot is never put away behind the user's back.
- Every Bot runs in the "No project" scratch project. Its instructions forbid touching files, so its
  folder holds nothing; a project would only tie it to one repo and hide that its workers go anywhere.
  Nuko's optional home project (`botConfig.homeProject`) keeps the thread there and only changes the
  folder a turn runs in, in [`nuko/botHome.ts`](../../apps/server/src/nuko/botHome.ts), so lists,
  grouping and stand-ins are untouched. A provider session keeps the folder it opened in, so changing
  the home drops the Bot's sessions, as switching a thread's worktree does, and so does deleting the
  home project or changing its root or tracked folders
  ([`nuko/botHomeMoves.ts`](../../apps/server/src/nuko/botHomeMoves.ts)).
- A Bot's own skills, MCP servers and secret names (`botConfig.tools`) are names only, resolved on the
  machine that runs the session ([`nuko/botTools/`](../../apps/server/src/nuko/botTools/)). A
  "machine" name is looked up in every provider's own config and skill folders there, not only the
  session's provider, and one found only in another provider's config is added like a Nuko server.
  Nothing is copied between configs, so an edit where the server was defined reaches the next session. Picked
  MCP servers join the per-session servers T3 already sends every provider (Claude through the SDK's
  `mcpServers`, Codex through its thread config), so there is no `--strict-mcp-config`: it would drop
  the machine's user and plugin servers that every session relies on. Project skills are symlinked
  into `<base>/bot-tools/<thread>/.claude/skills` and added as a workspace root, which Claude loads
  like `--add-dir`. No other provider has a per-session folder: Codex and Cursor read fixed folders,
  and OpenCode reads extra ones from config, which its shared service would hand every session. So
  elsewhere Nuko carries the skill itself: the turn prompt lists it (`nukoCarriedSkillsNote`) and
  `t3_bot_skill` returns its text. Writing into `~/.agents/skills` or a repo would give the skill to
  every session there, so Nuko never does.
  A home project's skills join the resolution with no name stored (`homeProject` on their checks),
  so they follow the project's folders instead of a saved list. They are kept out of `nukoNeedsYou`:
  only the project can change one, so a fix button or a **Needs you** item would point nowhere.
  The session runs in the home folder, so the provider loads that folder's skills and servers by
  itself, and the home project's skill switches apply (a Bot's thread sits in the scratch project,
  so the resolver hands the session the home project's switches). Skill switches are by name, so a
  home skill and a pick of the same name can't both be on: saves refuse such a pick
  (`nukoHomeSkillClash`, checked by `t3_bot_create`, `t3_bot_tools_update` and the page's
  metadata update), and one the project gains later resolves to the home copy while the pick shows
  Can't run. The 32-skill cap counts only home skills Nuko links or carries; the provider's own
  folder is never capped or switched off. Claude starts `.mcp.json` servers without asking in SDK
  sessions, so every name in the home `.mcp.json`, read at session start, goes to Claude as
  `disabledMcpjsonServers`, and a home server the Bot picked arrives only as one of Nuko's resolved
  servers. When that file can't be read, the session runs with `strictMcpConfig`, which also drops
  the machine's and user's servers, so that cost is paid only then.
  A missing name never stops the turn: one marked call in `ProviderTurnStartService` adds a note to
  the Bot's turn listing what is unavailable and why, with the rule to name it and stop rather than
  substitute another tool (`nukoUnavailableToolsNote`). Each check keeps the two-valued `status`
  for older clients and peers and adds `state`, `arrives` and `fix`. After a session opens, Claude
  and Codex report each of the session's MCP servers in an unpersisted `mcp_server.status` provider
  event (one `failed` per failed start), which `ProviderSessionManager` hands to
  `NukoBotToolsService.observeServerStatus`; the reports live in memory per Bot thread and overlay
  the checks, even for a live session that keeps the tools it opened with. Three failed starts in a
  row leave a server Nuko adds out of the Bot's sessions. The chat line is a `system_notice` the
  turn start writes with its running transition, for every problem, including a failure or
  sign-in the provider reported (`nukoNewToolNotices`, once per cause, in memory, so a restart can
  repeat a line once). Only it carries `nukoBotTool`, the only notices a Bot's chat shows, so the
  adapters' own notices, which repeat per session and differ by provider, stay out of it. The
  count of names that need Julio goes to
  `botConfig.toolsNeedYou` through `BotWakeReactor`, which feeds one **Needs you** item per Bot
  and never a push. Any change only queues the Bot; its write reads the count from the Bot's saved
  provider and names, as the page does, so a write that lands late cannot leave a stale count, and
  `revision` lets an open page refresh when a status changes at the same count.
  Sessions fix their MCP servers and skills when they open, so a change to the names ends the
  Bot's sessions in the same dispatch and is refused mid-turn, as a home change is. A tool call
  cannot wait for an idle moment, so `t3_bot_tools_update` (for the caller or a Bot that reports to
  it) queues the change in memory and tries it at once;
  [`nuko/botHomeMoves.ts`](../../apps/server/src/nuko/botHomeMoves.ts) tries again when the Bot's turn
  ends. The save holds a per-Bot lock, reads the Bot, checks each queued change in order against
  it, refuses only those that fail, and sends the rest as one command, so a turn that starts between
  two saves cannot open with half of them. An add keeps its names as given, and the save decides
  where each comes from under the lock, so a waiting add never acts on sources that changed since its
  call. When the result differs from what that call showed, or the change is refused after the call
  returned, the Bot that asked gets a queued notice. The turn-end save runs on its own fiber, since
  placement reads disks and must not hold up other Bots' wakes. The stored names
  always match the live session.
  Every writer sends `toolsChange` (names to add and remove), which the orchestrator applies to the
  set saved at that moment under the thread's command lock. Never write a whole set computed from an
  earlier read: a Bot's own save landing between that read and the write was lost that way, and no
  re-read narrows the window. Pages also send `tools` and `toolsBase` so an older server, which drops
  `toolsChange`, still saves the edit with its compare-and-set.
- A worker gets only the entries its Bot hands it in `botTools` on `t3_thread_launch` or
  `delegate_task`, stored by worker thread in `nuko_worker_grants` as kind, name and source, so a
  same-named entry added later is not picked up. The grant is written before the thread exists
  because the worker's first turn starts asynchronously right after the commit; a launch that fails
  before its thread exists deletes it, and a fresh attempt with the same `clientRequestId` replaces
  it, so a retry never inherits a failed attempt's grant. It is re-checked against the Bot's list at
  each session start (`subjectOf` in
  [`nuko/botTools/service.ts`](../../apps/server/src/nuko/botTools/service.ts)). Grouping is not used
  for this: the user can regroup threads, and a worker must not gain the Bot's accounts that way.
- Workers are `groupedUnderThreadId`, one level deep. Threads a thread launches join its group, so a
  Bot's launches become its workers, in whatever project each one names.
- Memory is `<base>/bots/thread-<id>/`: `preferences.md` (the user's instructions) and one file per
  note in `notes/<slug>.md`, whose header holds its title and one-line summary. The index the Bot
  reads is built from those headers on every read, so hand edits cannot leave it stale. Bots reach
  memory only through the `t3_bot_*` tools: their instructions forbid file tools, and provider
  sandboxes treat paths outside the workspace differently. These files are user-owned; the server
  only moves an old single `notes.md` to `notes/notes.md`, once.
- Explicit watches (threads that are not its workers, workflow runs) live in `<base>/bots/watches.json`,
  read once and matched in memory against every milestone.

## Instructions

Bot instructions ride on every Bot turn's prompt
([`botInstructions.ts`](../../apps/server/src/bots/botInstructions.ts)), not in a file. Claude reads
`CLAUDE.md` and Codex `AGENTS.md`, so a file could not reach every provider; a seeded file also went stale for existing Bots. The text tells a Bot to
delegate and never run shell commands, read code or edit files; `evals/mcp-tool-use` holds the
case for it.

## What the user sees

The chat is the Bot's messages to the user, not its session. A turn answers in the chat only when
the message that started it belongs there: the user's own, or one another agent sent
(`isBotChatMessage` in contracts). Turns a wake or a scheduled task starts are private; the Bot
reaches the user from them only with `send_to_user`, so routine work makes no noise. Clients filter
on that rule; the server stamps `botConfig.messagedAt` when a Bot run settles having told the user
something, and unread, web notifications and mobile cards key off that instead of a finished run.

The chat also shows one line per action the user would otherwise ask about. The server decides
which: Nuko's Bot tools (and `t3_thread_send` to another Bot) put a `nukoChat` event in their result
([`contracts/nuko/botChat.ts`](../../packages/contracts/src/nuko/botChat.ts)), compaction keeps it,
and the projection stores those items as inline work output, so they arrive with the first page of
history instead of in a deferred work batch. Clients accept the event only from those tools. A
proposed instruction change and an undoable memory save keep their state in Nuko's own tables, and
only client RPCs decide them, so a Bot cannot apply its own proposal.

A question card (`t3_bot_ask`) is one row in `nuko_bot_questions`, and that row is the only record
of the user's answer and of whether the Bot still has to get it: the answer and the intent to
deliver it are written by one statement, and nothing else keeps a copy. The answer reaches the Bot
as the user's own queued message, which
[`questions.ts`](../../apps/server/src/nuko/botChat/questions.ts) sends and follows from what is
stored (the row, the message and its run), never from what a send returned. It looks when an answer
is recorded, when the Bot's thread changes, at startup and every 30 seconds, so a restart at any
step resumes delivery; a wait that no stored event ends has a deadline, after which the card says
the answer did not arrive and offers Send again. The card, its place in the chat and the Needs you
entry are all read from the rows. Because a Bot treats the user's messages as approvals, nothing may
change an answer's words once queued: the orchestrator refuses to edit an answer message, and
`t3_queue` refuses an agent's edit of any queued message the user wrote.

## Messages to a Bot

Any thread reaches any of the user's Bots by name with `t3_bot_message`
([`nuko/botMessage.ts`](../../apps/server/src/nuko/botMessage.ts)): this machine's Bots first, then
each linked machine's through a forwarded `t3_bot_list`. It sends as `t3_thread_send` would, with
the same mode and link checks, so the message is `createdBy: "agent"` and names its sender thread
(`senderThreadId` here, `linkedSender` over a link). Nothing an agent sends can pass as the user's:
`nukoIsJulioMessage` rejects any message with a sender thread.

The Bot's answer goes back to every thread whose message started or joined the turn
([`replyToSender.ts`](../../apps/server/src/nuko/botChat/replyToSender.ts)), except the Bot's own
workers, which it answers itself. A thread on a linked machine gets it pushed as a forwarded
`t3_thread_send`; a linked Bot is left to the watch its own server keeps on the Bot. The outbox
worker that delivers answers is built before peer forwarding, so the linked-worker layer hands it
the sender through `NukoLinkedBotReplyHolder`. That sender saves each answer to
`bots/linked-bot-replies.json` before it tries it, and retries from that file, so an offline
machine never holds up the Bot's later effects and a restart does not lose the answer.

An `@Bot` mention is a thread context record pointing at a Bot. The user's own client sends their
words to that Bot as a second message
([`client-runtime/nuko/botMentions.ts`](../../packages/client-runtime/src/nuko/botMentions.ts)),
with a link back to the thread it was written in. In a Bot's own chat a mention only names another Bot for that Bot, unless the message opens with it. The client sends it, not the server, so it stays
the user's attested message on whichever machine the Bot runs, and no link has to vouch for who
typed it.

## Who may act as a Bot

- MCP scopes carry `bot`, fixed when the thread's credential is issued, since a thread never changes
  role. It decides discovery: Bot tools and `t3_workflow` are listed only to Bots (`t3_workflow`
  only while Labs → Workflows is on), so ordinary threads pay no context for them. Every Bot tool
  call still checks `BotService.isBot`. MCP events stay hidden from every thread, Bots included:
  Bots hear milestones in-process through their wakes.

## Wakes

[`BotWakeReactor`](../../apps/server/src/bots/BotWakeReactor.ts) feeds `MilestoneHub` events to
`BotService.handleMilestone`, which wakes a worker thread's leader and every Bot watching the target
with a queued message. Its command id derives from the milestone and Bot, so a repeat replays the
first send. A workflow run a Bot starts with `t3_workflow` is watched for it. A run watch also
matches its agent-step threads' milestones (they carry `workflowRunId`) except their turns ending,
which `workflow.run_ended` reports for the run. A thread watch ends when the thread's turn settles
and a run watch when the run ends; workers are never unwatched. Milestones are in memory, so the end of a
turn is also staged in `nuko_worker_held_ends` in the transaction that ends the run: one row per
thread, the newest end no Bot has been told, which startup and a periodic scan resolve. A settle
wakes a Bot only when its run is the staged one, and an end that did not complete waits while a
later turn runs. A turn a restart cut has not ended while Nuko continues it: its staged end and open
work wait while the outbox or the orchestrator owns the next step. Both tell the outcome one way
([`restartContinuation.ts`](../../apps/server/src/nuko/restartContinuation.ts)): `cancelled` when
someone stopped the work, `interrupted` when it ended early without a Stop. Milestones are local, so wakes cover this
environment's threads and runs only.

## Goals

A Bot's standing goals live on `botConfig.goals`, not in a table: the list is small (at most 20 open
and the 5 newest settled), it then reaches every client, the standby copy and the memory read with
the thread, and it changes through the same checked `thread.metadata.update` as the reporting chain.
Each change names one goal (`nukoBotChain.addGoal`, `changeGoal` or `removeGoal`), so two edits at
once cannot undo each other; the server refuses an unknown id or a 21st open goal.

To read a Bot's goals from server code (a heartbeat, a brief), take the Bot's thread shell and pass
`botConfig.goals` to `nukoOpenBotGoals` or `nukoBotGoalsInOrder` from
[`contracts/nuko/botGoals.ts`](../../packages/contracts/src/nuko/botGoals.ts). Both use the one order
every reader shows: open goals by priority, then nearest due day, then oldest; settled goals after,
newest first. The Bot itself sees them as `goals` in `t3_bot_memory_read`, and the open goals of
every Bot below it in the chain as `reportsGoals`.

`setBy` records who set a goal: `julio` from his page or a Bot turn his own message started, `bot`
otherwise. A turn he did not start may only complete his goals
([`botGoalsTool.ts`](../../apps/server/src/nuko/botGoalsTool.ts)), because text from a worker or a
web page can steer such a turn.
