# A Bot's skills and tools on any provider, model and machine

Design for Julio's review, written 2026-12-01. Packages 1 to 8 and 10 are built, and package 9's first half: routines follow their Bot's model, a machine name means the machine, skills carried by Nuko, and an MCP decision for every provider (1 to 4); a missing tool no longer stops the turn, and each tool has a real status (5); Sign in, Add, Try again and Remove on each row, on web and iPhone (6); the line before a provider switch in the web composer, and adding and removing tools on iPhone (7); routine runs and heartbeats get the Bot's tools, and workers get the ones the Bot hands them by name (8); package 9's first half shows a Bot's tools as its standby sees them, and the stand-in names the tools it lacks; a new Bot starts with its home project's skills, is offered its servers, and says what needs you (10). The rest is being built in order. OpenCode carries skills through Nuko too: its newer service is shared by every session, so a session-only skill folder there would leak to the others. It extends [A Bot's own skills, MCP servers and secrets](SPEC.md#a-bots-own-skills-mcp-servers-and-secrets) from PR #163. Terms are in [the glossary](GLOSSARY.md).

Two words used throughout. A **provider** is the agent program that runs a Bot's turns: Claude, Codex, OpenCode, Cursor, or an agent that speaks ACP (Agent Client Protocol, the common protocol Kiro, fx and the registry agents use). An **MCP server** is a program or web address that gives an agent extra tools, such as Linear or Sentry.

## How it feels

1. **You give a Bot its tools once.** The list on its page never mentions Claude or Codex.
2. **Switch the provider or the model and the tools come along.** Before you confirm a switch, the picker says in one line what will happen: "All 7 tools work on Codex", or "6 work, sentry needs a sign-in on Codex".
3. **A Bot always answers.** A missing tool no longer stops its turn. The Bot starts without that tool, its chat shows one line with the button that fixes it, and the Bot tells you when the task in front of it needs that tool. It does not work around it.
4. **One status per tool, one button per problem**, on desktop, web and iPhone.
5. **Nuko does alone what is safe and asks for the rest.** It carries tools between providers and copies skill files between your machines on its own. Signing in to an account, entering a secret, starting a new program on another machine, and anything that changes what you pay wait for one tap from you.

### An example

Nico runs on Claude on the Mac. It has the `linear` server, a `triage` skill from the Nuko project, and the secret name `LINEAR_TOKEN`.

- You pick a Codex model for Nico. Under the picker: "On Codex: 2 ready, linear needs a sign-in." You confirm.
- Nico's next turn runs on Codex. The skill works and the secret is filled in as before. Its chat shows "Started without linear: it needs a sign-in on Codex. **Sign in**". You tap it and sign in once. The next turn has Linear.
- Nico's morning routine now runs on Codex too. The one routine you had set to a cheaper model keeps that model.
- Nico starts a worker on the VPS and hands it the `triage` skill. Nuko copies the skill's files to the VPS without asking.

## What goes wrong today

Read in the code on 2026-12-01, `main` at `f17601d751`.

| Case                                            | What happens today                                                                                                                                     | Where                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Switch a Bot from Claude to Codex               | Every name picked "from this machine" is looked up in the new provider's own config. It is usually not there, so the Bot's next turn refuses to start. | `nukoMachineServers` and `nukoMachineSkillFolders` in [`inventory.ts`](../../apps/server/src/nuko/botTools/inventory.ts) answer per provider, and with nothing for any provider but Claude and Codex |
| A project skill on a provider other than Claude | Missing, unless the Bot runs on Codex and the skill sits in its home project's `.agents/skills`.                                                       | `LOADS_ADDED_SKILL_FOLDERS` in [`resolve.ts`](../../apps/server/src/nuko/botTools/resolve.ts) holds only `claudeAgent`                                                                               |
| One name is missing                             | The whole turn is refused.                                                                                                                             | The `nukoBotToolsRefusal` call in [`ProviderTurnStartService.ts`](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts)                                                                |
| Change a Bot's provider or model                | Its routines keep the model the Bot had when each routine was created.                                                                                 | `existing?.modelSelection ?? bot.modelSelection` in [`RoutineService.ts`](../../apps/server/src/nuko/routines/RoutineService.ts)                                                                     |
| A routine run, a heartbeat or a worker          | Gets none of the Bot's tools.                                                                                                                          | `sessionTools` in [`service.ts`](../../apps/server/src/nuko/botTools/service.ts) returns the plain session tools for any thread that is not a Bot                                                    |
| An HTTP MCP server on an ACP agent              | Refused, because Nuko cannot know before the session starts whether the agent accepts HTTP servers.                                                    | `ACP_DRIVERS` in `resolve.ts`                                                                                                                                                                        |
| A Bot on Antigravity, Pi or Muse                | Every MCP server the Bot picked is refused.                                                                                                            | `LOADS_SESSION_MCP_SERVERS` in `resolve.ts` leaves those three out                                                                                                                                   |
| Another machine                                 | The page checks only the Bot's own machine and its current provider.                                                                                   | `inspect` in `service.ts`                                                                                                                                                                            |
| iPhone                                          | The list is read-only.                                                                                                                                 | [`NukoBotToolsSection.tsx`](../../apps/mobile/src/features/nuko/NukoBotToolsSection.tsx)                                                                                                             |

## The design

### One rule

**A Bot's tools belong to the Bot. Nuko carries them to whatever provider, model and machine runs the Bot's work, and asks you only for what it cannot or should not do alone.**

A Bot still stores names only, and the machine that runs a session still looks each name up when the session starts. Three things change:

1. **A name is looked up on the machine, not in one provider's config.** "From this machine" comes to mean any provider's config and skill folders on that machine, plus Nuko's own MCP settings.
2. **For each name, Nuko picks how it reaches the provider in use.** In order of preference: the provider loads it itself; Nuko adds it to the session; Nuko carries it (described below).
3. **A name Nuko cannot deliver is left out and reported.** It no longer stops the turn.

### Skills: translate, mirror, or warn?

**Decision: none of the three as a rule. One `SKILL.md`, used as written. Nuko loads it natively where the provider can take an extra folder for one session, and carries it itself everywhere else. It warns only when a skill uses a setting that works on one provider alone.**

Why no translation: Claude Code, Codex, OpenCode and Cursor all read the same Agent Skills format, a folder with a `SKILL.md` that starts with a name and a description. Their docs say so, and the format has a public spec. There is nothing to translate.

Why no mirroring into provider folders: what differs is where each provider looks.

| Provider   | Reads skills from                                                                                        | Extra folder for one session?  | A Bot's picked skill arrives                                           |
| ---------- | -------------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------- |
| Claude     | `~/.claude/skills`, a project's `.claude/skills`, plugins, and folders added with `--add-dir`            | Yes                            | As a linked folder, as today                                           |
| Codex      | `.agents/skills` from the working folder up to the repo root, `~/.agents/skills`, `/etc/codex/skills`    | No documented way              | Natively when it is already in one of those folders, else through Nuko |
| OpenCode   | `.opencode/skills`, `.claude/skills` and `.agents/skills` in the project and in home, plus a config list | Yes, a `skills` list in config | Natively where found, else through Nuko                                |
| Cursor     | `.agents/skills`, `.cursor/skills`, `.claude/skills` and `.codex/skills` in the project and in home      | No documented way              | Natively where found, else through Nuko                                |
| ACP agents | Depends on the agent                                                                                     | Unknown                        | Through Nuko                                                           |

Codex and Cursor read fixed folders. Writing a Bot's skill into `~/.agents/skills` would hand it to every session on the machine, and writing it into a project would dirty your checkout. So Nuko writes into neither.

**"Through Nuko"** works like this. The Bot's turn prompt lists each such skill by name and description. When the Bot decides a skill fits, it calls one Bot tool, `t3_bot_skill`, which returns the skill's text and the folder that holds its scripts and reference files. This is the same two-step loading every provider does internally (a short list first, the full text on demand), and it is the approach the Agent Skills guide describes for a host application. It behaves the same on every provider.

**What is lost through Nuko, and the only warning.** Some skills carry provider-only settings: on Claude, things like `allowed-tools`, `hooks`, `model` or `context: fork`; on Codex, an `agents/openai.yaml` file. Those apply only when that provider loads the skill itself. When such a skill goes through Nuko, its row stays Ready and its detail line says "Its Claude-only settings do not apply on Codex". A skill marked as user-invoked only (`disable-model-invocation`) is left off the Bot's list but still loads when you ask for it by name.

### MCP servers

A server reaches a session in one of two ways.

- **The provider already has it** in its own config. Nothing to do. It keeps its own sign-in.
- **Nuko adds it to the session.** Nuko holds the definition (the command to run, or the web address and headers) and passes it to the provider when the session starts. This already works on Claude, Codex, OpenCode and Cursor, and on ACP agents for servers that run as a local program.

Two gaps close:

1. **A server that only another provider knows.** Say `linear` is defined in Claude's config and the Bot now runs on Codex. Nuko reads the definition from Claude's config on the same machine and adds it to the Codex session. Nothing is copied into Codex's config: if you later change the server in Claude's config, the Bot's next session gets the change. The two formats hold the same facts (command, arguments, environment, or address and headers), so this is a field mapping. What does not carry is a sign-in, covered below.
2. **HTTP servers on ACP agents.** ACP requires every agent to accept servers it starts as a local program (stdio) and makes HTTP optional. Nuko already ships a small relay that presents its own HTTP server to ACP agents as a local program ([`AcpMcpStdioBridge.ts`](../../apps/server/src/mcp/AcpMcpStdioBridge.ts)). The same relay, given any address and headers, makes every HTTP server work on every ACP agent.

Antigravity, Pi and Muse each need a decision in their adapter. Where a provider can take no added server, the row says "Can't run on Pi" and the Bot runs without it.

### Secrets and sign-ins

Unchanged: a Bot stores secret names, never values. Each machine fills them in from its own access to the 1Password vault **Agent Secrets**. Nuko never copies a secret between machines. Machines signed in to the same 1Password account read the same vault, so a secret saved once is there for all of them.

New:

- **Add a secret from the Bot's page.** A row that says "Needs secret" has an **Add** button. It opens a private entry field, the value goes straight to the machine that needs it, and that machine saves it to the vault. The value never appears in a chat, a log or the Bot's config. If that machine can read the vault but not write to it, the row says so and tells you to add it in 1Password.
- **Sign-ins stay with each provider.** When a server uses a browser sign-in (OAuth), each provider keeps its own sign-in in its own store, and none of them shares it. So the first time a Bot uses such a server on a new provider or a new machine, the row says "Needs sign-in on Codex" with a **Sign in** button. It starts that provider's own sign-in and gives you the link. On the machine itself that is one tap and the sign-in. From another device you also paste back the address the browser ends on, because the provider listens for the answer on its own machine. The Claude and Codex adapters already hold sign-in code for ordinary threads, including the pasted address; I saw where it is called, not the whole flow, so package 6 starts by tracing it.

### A missing tool no longer stops the Bot

Today one missing name refuses the whole turn. With several providers and machines in play, that would turn every switch into a dead Bot until you fix it. So:

- The session starts with every tool that is ready.
- The Bot's prompt gets a short note listing what is unavailable and why, and this instruction: if the task needs one of these, say which and stop; do not use another tool in its place.
- The chat shows one line per new problem, with its button. It is not repeated every turn.
- A routine run gets the same note. If its job needs the missing tool it reports that, which wakes the Bot once.

This is the one change to what PR #163 shipped that you should confirm. The cost: a Bot can start a task half-equipped. The note, the instruction (tested with eval cases) and the chat line are the protection.

### What Nuko does alone and what waits for you

| Nuko does it alone                                                      | Waits for one tap                                               | Never done by Nuko                                           |
| ----------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------ |
| Carry a skill or server to another provider on the same machine         | Sign in to an account (OAuth) on a provider or machine          | Copy a secret from one machine to another                    |
| Copy a picked skill's files to another machine that runs the Bot's work | Save a new secret (you type it)                                 | Copy a sign-in between providers or machines                 |
| Re-read a rotated secret and restart the session between turns          | Let a Bot's server start on a machine where it never ran before | Install a program a server needs (`npx`, `uvx`, a CLI)       |
| Leave a crashing server out and keep the Bot answering                  | Switch a Bot to another provider or model                       | Switch provider or model on its own, unless you set a backup |

In one line: **skill files, and config on the same machine, move by themselves; accounts, secrets, new programs and spending are yours.**

## Every path

### 1. Switching a Bot's provider

| What         | What happens                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skills       | All keep working. Each loads natively if the new provider reads its folder, otherwise through Nuko.                                                                                                                                                                                                                                            |
| MCP servers  | Servers from Nuko's settings or a project are added to the new session as before. Servers from the old provider's config are read from there and added. A server with a browser sign-in shows "Needs sign-in" once.                                                                                                                            |
| Secrets      | Unchanged. They are filled in by the machine, whatever the provider.                                                                                                                                                                                                                                                                           |
| Memory       | Unchanged. Bot memory, shared memory, instructions, notes, goals and open work are stored by Nuko, not by the provider. Anything a provider remembers on its own (Claude Code's memory files, Codex's memories) stays behind; Bots do not depend on it.                                                                                        |
| The chat     | The Bot keeps the thread of the conversation. T3 already hands the chat's history, within a size limit, to the new provider's session when any thread changes provider (`create_with_handoff` in [`ProviderSwitchService.ts`](../../apps/server/src/orchestration-v2/ProviderSwitchService.ts)). The old provider's own context does not move. |
| Routines     | Follow the Bot to the new provider, except routines you gave their own model.                                                                                                                                                                                                                                                                  |
| Running work | A switch asked for while the Bot is mid-turn applies after that turn. Workers already running keep the provider and model they started with. A routine run in progress finishes as it started.                                                                                                                                                 |

### 2. Changing a model, and models for single routines and tasks

- **The tool list does not depend on the model.** Changing the model inside a provider keeps every skill, server and sign-in.
- **Size is the one thing a model changes.** Every tool a server offers costs context. Nuko compares the size of the Bot's tool list, as last reported by the provider, with the chosen model's context window. Past a tenth of the window, the picker and the page say so with numbers: "linear and github add 84 tools, about 14% of this model's context". Claude Code defers tool definitions on its own by default; where a provider does not, the fix is a larger model or one server fewer, and both buttons are on the line.
- **A routine follows its Bot by default.** Its run uses the Bot's provider and model as they are when the run starts. Heartbeats already pick their model at run time.
- **A routine can have its own model.** Set it on the routine's row, or ask the Bot ("run the morning brief on the cheap model"); the Bot may set it only in a turn your own message started, because a model is a cost. The row then says "Model: set for this routine" with **Use the Bot's model**.
- **A single task can have its own model.** When a Bot starts a worker on another provider or model, that choice belongs to that worker alone. Tools the Bot hands it are worked out for the worker's own provider.

### 3. Other machines and the standby

A Bot's home machine is fixed in this version ([home and standby](home-and-standby.md)). Its work reaches other machines three ways: a routine or worker that runs there, a worker moved there, and the stand-in on its standby.

On a machine that lacks something:

| Missing there              | What Nuko does                                                                                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A skill's files            | Copies them from the Bot's home, on its own, into Nuko's data folder on that machine (never into a provider's folder or a repo). Refreshes the copy when the files change. Proposed limits: 5 MB and 500 files per skill, skipping hidden files, `node_modules` and anything the credential check flags. |
| A server's definition      | "Not set up on VPS", with **Set up**. One tap copies the definition without any secret value and lets that Bot's work start it there. It waits for you because it starts a program on another machine.                                                                                                   |
| A secret                   | Nothing to copy if the machine reads the same vault. Otherwise "Needs secret" with **Add**, or a line saying that machine has no 1Password access.                                                                                                                                                       |
| A sign-in                  | "Needs sign-in" with **Sign in**.                                                                                                                                                                                                                                                                        |
| A program the server needs | "`uvx` is not installed on VPS", with **Ask Nico**, which puts that request in the Bot's composer for you to send. Installing goes through the Bot's normal approvals.                                                                                                                                   |

One button at the top, **Fix on VPS**, applies everything Nuko may do alone and then walks you through the taps that are yours.

**The stand-in on a standby** stays as it is: it answers in text with no tools at all. The one addition: its prompt lists the tools the Bot has that it does not, so it says "I can't reach Linear from the standby" and does not guess.

### 4. Workers and routine runs

- **Routine runs and heartbeats get the Bot's tools.** A routine is the Bot's own standing job, so "check Linear every morning" must have Linear. The names are worked out on the machine and provider the run uses, with the same statuses.
- **A run started by an outside event gets them only if you allow it on that routine.** A webhook or a watched GitHub event brings text from outside into the run. Skills stay on; the Bot's MCP servers and secrets need the routine's **Use the Bot's servers and secrets** switch, off by default.
- **A worker gets what the Bot hands it, and nothing by default.** Workers run code from repositories, where text in a file or an issue can steer an agent. A Bot's servers carry your accounts. So the Bot names the tools a task needs when it starts the worker, the worker gets exactly those, and the worker's row shows which. Workers still get everything their machine and project give every session.

### 5. Home project, and names that clash

- **Tools are not tied to the home project.** A tool picked from a project keeps pointing at that project when the home changes or is removed.
- **A home project's skills come along automatically.** A Bot with a home project has that project's skills on every provider: natively where the provider reads the folder, through Nuko elsewhere. They show in their own group, "From the home project", and follow the project as skills are added or removed. Change the home and the group changes with it.
- **A home project's MCP servers are offered, not granted.** A server in the project's `.mcp.json` carries access and usually needs a secret. It shows as a suggestion with **Add**.
- **No home project.** The Bot runs in its scratch folder. Its tools come from the machine, Nuko's settings and the projects you picked from. Nothing else differs.
- **A picked tool's project is deleted.** "Not found", with **Remove**, and **Use the one in Nuko** when the current home has a tool by the same name.
- **The same name at machine level and Bot level.** The Bot's own pick wins for that Bot, and the machine's stays as it is for every other session.
  - Servers: the session gets the Bot's definition under that name. The row says "Replaces this machine's `linear` for this Bot".
  - Skills: Claude by itself would keep the machine's skill under the plain name and rename the added one. So on a clash Nuko delivers the Bot's pick itself and switches the machine's same-named skill off for that Bot's sessions only, which Claude, Codex and OpenCode all allow per session.
  - A Bot cannot pick two servers, or two skills, under one name. The picker greys the second one out and says why.

### 6. Creating a Bot

- **From the New Bot sheet.** Name, model and home project as today. Nothing else is required: a new Bot has the machine's own tools like any session. After you pick a home project the sheet adds one line: "Skills from this project come along. Its servers: **Add linear**, **Add sentry**".
- **From chat, or from another Bot.** The creating Bot already restates the job and waits for your yes. That restatement now lists the tools it will give the new Bot, each with its status on this machine: "It will have linear (ready) and LINEAR_TOKEN (ready)". Your yes covers that list. The new Bot does not inherit its creator's tools; the creator names what the job needs. It starts on the creator's model, as today.
- **First message.** A new Bot checks its tools when it is created. If something needs you, its first message says so with the button.

### 7. What you see

**Skills & tools on the Bot's page**, the same on desktop, web and iPhone:

```
Skills & tools                               All ready on Mac
Runs on   [ Mac · Claude ]  [ VPS · 2 need you ]  [ Standby: mini ]

linear         MCP server    Ready
sentry         MCP server    Needs sign-in on Codex        [Sign in]
LINEAR_TOKEN   Secret        Ready
From the home project
triage         Skill         Ready
+ Add
```

One status per row, and one fix button when it is not Ready. Every row you can edit also keeps a small remove control (the × on web, **Remove** on iPhone), because a name added by mistake must come off even while it needs a fix; a row whose fix button is **Remove** gets no second one:

| Status          | Means                                                                      | Button          |
| --------------- | -------------------------------------------------------------------------- | --------------- |
| Ready           | It will be there when the Bot's next session starts.                       | none            |
| Needs sign-in   | The server wants a browser sign-in on this provider and machine.           | **Sign in**     |
| Needs secret    | A secret name is not in the vault this machine reads.                      | **Add**         |
| Not set up here | This machine has never run this Bot's server.                              | **Set up**      |
| Program missing | The server's command is not installed here. The row names it.              | **Ask the Bot** |
| Failing         | The server crashed or did not connect. The row shows the first error line. | **Try again**   |
| Not found       | The skill, server or its project is gone.                                  | **Remove**      |
| Can't run on Pi | The Bot's provider (Pi in this example) cannot take it at all.             | **Remove**      |

How a tool arrives (loaded by the provider, added by Nuko, through Nuko) is a detail line under the row, not a status. You never need it to decide anything.

- **The machine chips** are the machines where this Bot's tools were needed lately: its home, its standby, and machines where its routines ran or its workers got tools. Tap one to see the same list for that machine. A machine that cannot be reached shows when it was last checked.
- **The model picker**, in the composer and on the page: choosing a model on another provider shows the one-line preview before anything changes. When everything is ready there is no extra step.
- **In the chat**: one line per new problem with its button, as in the example above.
- **In the sidebar and on the phone's home**: a small mark on the Bot's row only when something needs you. One item per Bot in **Needs you**, list only, never a notification by itself.
- **iPhone** gets the full list, every fix button, and add and remove. Entering a secret uses the private entry field. The server still checks the same permissions as on desktop.

### 8. When something breaks

| What breaks                                            | What happens                                                                                                                                                                                                                                   | What you read                                                                                                           |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| The provider is down, signed out or at its usage limit | The turn does not start. Nuko does not switch provider on its own, because that changes what you pay. If you set a backup model on the Bot, it uses that and says so.                                                                          | "Claude isn't answering on Mac (usage limit until 3 PM). **Try again** or **Switch to Codex: all 7 tools ready**"       |
| The model was removed                                  | Nuko sees it in the provider's model list. With a backup model set, the Bot uses it. Without one, the Bot stops and asks, as a notification, since it is your decision. A routine that had its own, now removed, model goes back to the Bot's. | "That model is no longer offered. **Use** the provider's current default, or **Choose**"                                |
| A secret was rotated                                   | Nuko reads secrets again at each turn start. When a value changed, the session restarts between turns by itself.                                                                                                                               | Nothing, when it works. If the server then fails to sign in: "linear is failing: sign-in rejected. Check LINEAR_TOKEN." |
| A server crashes or will not start                     | The Bot runs without it. After three failed starts in a row Nuko leaves it out, so turns do not wait on it, until you tap Try again.                                                                                                           | "Started without sentry: it stopped right after starting (`ECONNREFUSED`). **Try again**"                               |
| The tool list is too large for the model               | Where the provider defers tools itself, nothing. Otherwise the size warning before you switch, and after a failed start the reason in plain words.                                                                                             | "This model's context is too small for this Bot's tools. **Pick a larger model** or **Remove a server**"                |
| 1Password cannot be read on a machine                  | Every server that needs a secret there is left out. One line for the machine, not one per secret.                                                                                                                                              | "VPS can't read 1Password, so 3 servers are off there."                                                                 |
| Another machine is unreachable                         | Its statuses keep their last values and say how old they are.                                                                                                                                                                                  | "VPS: last checked 2 hours ago, not reachable now."                                                                     |
| A routine misses a tool it needs                       | The run reports it and wakes the Bot once. The same cause is not raised again until it changes.                                                                                                                                                | From the Bot: "The morning check could not read Linear: it needs a sign-in on Codex."                                   |

What the Bot itself says is one sentence, only when the task needs the missing tool: which tool, why, and that the fix is on its page. It never substitutes another tool silently.

## Why this design

Each choice, with the alternative it beat.

- **Carry skills through Nuko, not copies in each provider's folders.** Copies in `~/.agents/skills` or in a project would be loaded natively everywhere, slash commands included. They would also give a Bot's skill to every other session on the machine or leave files in your repos, and they would go stale. Carrying costs a few hundred characters of prompt per skill and loses provider-only settings, which is why native loading stays wherever a provider offers a session-only folder.
- **Read a server's definition where you defined it, not a Nuko gateway.** The alternative is for Nuko to connect to every server itself and offer all their tools through its own MCP server. That would mean one sign-in per machine instead of one per provider, secrets that never enter a provider's process, and every provider covered at once. It also means Nuko has to implement the whole MCP client side (two transports, OAuth, every optional feature), adds a hop to every tool call, and changes the tool names models see. That is a large system to remove two taps. It becomes worth building if the experiment below shows sign-ins per provider are a real nuisance.
- **Start without a missing tool, not refuse the turn.** Refusing is predictable and can never half-do a job. It also makes every provider or machine change a possible dead Bot, at night included.
- **Workers get tools by name, not by inheritance.** Inheritance is less work for the Bot. It also puts your accounts within reach of any text a worker reads in a repo or a web page.
- **No automatic provider switch, but an optional backup model.** Switching alone keeps a Bot alive through an outage and silently changes your bill and the Bot's behavior. A backup you chose keeps both in your hands.

## What I checked

**Code, read in this worktree.** In full: `apps/server/src/nuko/botTools/` (`resolve.ts`, `service.ts`, `inventory.ts`, `tool.ts`, `tag.ts`, `runtimePolicy.ts`, `deferred.ts`), `packages/contracts/src/nuko/botTools.ts`, `botHomeMoves.ts`, `botCreateTool.ts`, `apps/server/src/mcp/resolveAgentTools.ts`, `packages/provider-core/src/server/mcpSession.ts` and `selectionTransition.ts`. In part: how each adapter passes servers and skill switches (`ClaudeAdapterV2.ts`, `CodexAdapterV2.ts`, and the Cursor, OpenCode and ACP adapters under `packages/`), `ProviderSessionManager.ts`, `ProviderTurnStartService.ts`, `ProviderSwitchService.ts`, `RoutineService.ts`, `routineTasks.ts`, `heartbeat.ts`, `botHome.ts`, the web `NukoBotToolsSection.tsx`, `AcpMcpStdioBridge.ts`, and the generated Codex app-server schema in `packages/effect-codex-app-server`. Only listed or searched, not read: `standby/`, `workerMove/`, `credentialFloor.ts`, the mobile section and the New Bot sheet. Docs read in full: `SPEC.md`, `docs/user/nuko-bots.md`, `docs/internals/bots.md`, `home-and-standby.md`, `routines.md`, `GLOSSARY.md`, `grok-bot-notes.md`.

**Official docs, fetched 2026-12-01.** I read the OpenCode skills page in full. The others I read through a question-and-answer extraction of the page, so treat their details as pointers and re-read the page before building on one.

| Topic                 | Page                                                                                                                                                                                          | What I took from it                                                                                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code skills    | [code.claude.com/docs/en/skills](https://code.claude.com/docs/en/skills)                                                                                                                      | Skill locations including `--add-dir`; on a name clash an added folder's skill runs under a prefixed name; follows the Agent Skills standard with Claude-only fields; watches folders for changes |
| Claude Code MCP       | [code.claude.com/docs/en/mcp](https://code.claude.com/docs/en/mcp)                                                                                                                            | Config scopes and files; `${VAR}` expansion; a headless or SDK session cannot run the OAuth flow; tool search defers MCP tools by default; `MCP_TIMEOUT`                                          |
| Codex skills          | [developers.openai.com/codex/skills](https://developers.openai.com/codex/skills), which now redirects to learn.chatgpt.com                                                                    | The fixed list of skill folders; symlinked folders are followed; `agents/openai.yaml`; `[[skills.config]]` only enables or disables                                                               |
| Codex MCP             | [developers.openai.com/codex/mcp](https://developers.openai.com/codex/mcp), same redirect                                                                                                     | `[mcp_servers.<name>]` keys; `codex mcp login`; signing in without a local browser by pasting the redirect address                                                                                |
| OpenCode skills       | [opencode.ai/docs/skills](https://opencode.ai/docs/skills/)                                                                                                                                   | Reads `.claude/skills` and `.agents/skills` too; a `skills` list in config adds folders; skills load through its `skill` tool                                                                     |
| OpenCode MCP          | [opencode.ai/docs/mcp-servers](https://opencode.ai/docs/mcp-servers/)                                                                                                                         | Local and remote entries; OAuth is automatic for remote servers and stored outside project config                                                                                                 |
| Cursor skills and MCP | [cursor.com/docs/context/skills](https://cursor.com/docs/context/skills) and [/mcp](https://cursor.com/docs/context/mcp), which now redirect to docs.grok.com and name the product Grok Build | Skill folders including the `.claude`, `.codex` and `.agents` ones; `.cursor/mcp.json` and `~/.cursor/mcp.json`; nothing about the SDK                                                            |
| ACP                   | [agentclientprotocol.com/protocol/session-setup](https://agentclientprotocol.com/protocol/session-setup)                                                                                      | Every agent must accept stdio MCP servers; HTTP is optional behind `mcpCapabilities.http`                                                                                                         |
| Agent Skills          | [agentskills.io/specification](https://agentskills.io/specification) and [its guide for host applications](https://agentskills.io/client-implementation/adding-skills-support)                | The format and its limits (name up to 64 characters, description up to 1,024); a host lists skills in the prompt and loads one by file read or by a dedicated tool                                |

One fetch misled me and I discarded it: an extraction of the Codex app-server README claimed a parameter for extra skill folders. The generated schema in this repo shows `skills/list` takes only `cwds` and `forceReload`, so Codex gets no extra folder.

## Open questions, each as an experiment

1. **Does a Bot use a skill carried by Nuko as readily as a native one?** Eval: the same skill and matching task on Codex through Nuko and on Claude natively, ten runs each. It passes if the carried skill is loaded unprompted at least as often, and never on an unrelated task. Result, 2026-12-02 on Claude Sonnet 5.5: a carried skill was loaded and its bundled script run by full path in 10 of 10 runs, and left alone on an unrelated task in 10 of 10 (`bot-carried-skill-*` in `nuko.ndjson`). The eval cannot model Claude's native skill loading, so there is no matched native baseline; a live Bot on Codex loaded a carried skill the same way.
2. **Which definition wins on Claude when a session adds a server whose name is also in `~/.claude.json`?** Two echo servers under one name; ask which answered. If the session's does not win, a clash on Claude shows "Name clash" with **Use this machine's**, and the rule in section 5 is stated per provider.
3. **Will Codex load a `SKILL.md` from any path when a turn names it?** The app-server accepts a `skill` input item with a name and a path. Probe it with the script under `packages/effect-codex-app-server/test/examples/`. If it works, a skill you invoke by name on Codex can load natively.
4. **Does a session started through `@cursor/sdk` load the skill folders the Cursor docs list?** The docs cover the app and cloud agents only. If not, every skill on Cursor goes through Nuko.
5. **Does a Claude session Nuko starts in a home project load that project's `.mcp.json` on its own?** If it does, those servers must appear on the Bot's page as present, not as suggestions.
6. **Which providers defer tool definitions by themselves?** Claude Code does by default. Measure Codex, OpenCode and Cursor with one 80-tool server, so the size warning is shown only where it is true.
7. **Is a sign-in per provider a real nuisance?** After four weeks of use, count Sign in taps per Bot. If you switch providers often and it adds up, that is the case for the gateway.

## Decisions

Julio approved all four on 2026-12-02.

1. A missing tool no longer stops a Bot's turn: the Bot answers and its chat shows a one-tap fix. This replaces PR #163's refusal.
2. Routine runs and heartbeats get the Bot's tools. Runs started by an outside event get its servers and secrets only with the routine's switch on. Workers get only the tools the Bot hands them by name.
3. A backup model per Bot is built (package 11).
4. The iPhone gets full editing of Skills & tools, including adding secrets.

## Build packages

Smallest first. Each is one pull request and updates the docs it makes wrong: `docs/user/nuko-bots.md` (Skills & tools), the Bot tools paragraph in `docs/internals/bots.md`, the section in `SPEC.md`, and the glossary entry. Model-facing text gets eval cases in `evals/mcp-tool-use/cases/nuko.ndjson`. Data changes are additive, and the old-to-new database test must pass.

### Switching works

**1. Routines follow their Bot's model.**

- `nuko_routines` gains a mark for "this routine has its own model". Without it, a run takes the Bot's provider and model when it starts, the way a heartbeat's model is already chosen at launch in `routineTasks.ts`.
- At upgrade, a routine whose stored model equals its Bot's current model follows the Bot. Any other keeps its model and shows as set for this routine, so nothing changes on the day of the upgrade.
- The routine's row shows which, with **Use the Bot's model**, on web, desktop and iPhone. `t3_bot_routine_save` takes an optional model, accepted only in a turn Julio's message started.
- Accept when: after a Bot's model changes, the next run of a following routine uses the new one; a routine with its own model keeps it; resetting works; heartbeats behave as before; an eval case covers the new parameter.

**2. "From this machine" means the machine.**

- A machine name is ready when any provider's config or skill folder on that machine has it, for every provider instance configured there. A server only another provider knows is read from that config (Claude's user-level `mcpServers`, Codex's `[mcp_servers.*]` not set `enabled = false`) and added to the session. Environment references in either format are filled in at session start, as `${NAME}` is today.
- The picker lists the union, each choice once.
- Accept when: tests in `resolve.test.ts` cover both directions and both transports; in a real run, a Bot whose stdio server is defined only in Claude's config calls one of its tools after switching to Codex, and the reverse; a server that needs a browser sign-in reports that and not "missing"; no secret value appears in a check's text or a log.

**3. Skills through Nuko.**

- The Bot's turn prompt lists each picked skill its provider does not load itself. `t3_bot_skill` (Bots only) returns the skill's text, its folder and up to ten of its file paths, read fresh on every call.
- Descriptions are cut at the standard's 1,024 characters. User-invoked-only skills are left off the list and load by name.
- The detail line names provider-only settings that do not apply.
- Accept when: a project skill is Ready for a Bot on Codex, OpenCode, Cursor and one ACP agent; experiment 1 passes; an eval shows the Bot runs a bundled script by its full path; a Bot on Claude behaves exactly as before; the prompt growth is measured and bounded (a Bot names at most 32 skills today, and the home project's group in package 10 gets the same cap).

**4. Every provider gets a decision for MCP servers.**

- ACP agents get HTTP servers through the stdio relay, with headers passed in the relay's environment, never in its arguments.
- Antigravity, Pi and Muse each either take added servers or report "Can't run on" by name. OpenCode 1.x attached to an external server stays unsupported and says so; OpenCode 2 registers added servers there.
- Accept when: an HTTP server with a secret header works on an ACP agent that does not advertise HTTP; the secret is absent from every command line Nuko builds and from the protocol log; a table in `docs/internals/03_providers.md` lists each provider's answer; each adapter has a test.
- Found while building it: an ACP agent can copy MCP env into its own child's arguments. Claude's ACP adapter passes its whole MCP config, T3's own token included, on the `claude` command line, so on that agent a secret header shows in the process list. Nuko can't prevent that from its side; a server-side proxy like the Behest one would cover HTTP headers but not a stdio server's env.

### See it and fix it

**5. A missing tool no longer stops the Bot, with real statuses.**

- `NukoBotToolCheck` gains optional fields for the finer status, how the tool arrives, and the fix. The old `status` stays for older clients and peers.
- Turn start no longer refuses. The prompt note and the one-time chat line replace the refusal. The chat line needs a chat item the server makes itself; today those come only from tool results.
- After a session starts, the provider's own report (`mcpServerStatus` on Claude, `mcpServerStatus/list` on Codex, the `mcp.add` answer on OpenCode) sets Failing and Needs sign-in. Three failed starts in a row leave a server out until Try again.
- The Bot's row and **Needs you** show one item per Bot, list only.
- Found while building it: Codex reports a server's state only as it starts, so on Codex a server that dies mid-session shows Failing at its next start. On Claude, a live run showed that a stdio server that dies mid-session is started again by Claude on its next call, so it stays Ready while it restarts; a server that cannot start shows Failing with Claude's error line. **Try again** on the row retries a left-out server.
- Found while building it: the three-failure exclusion and the provider's reports are kept in memory, so a Nuko restart retries every server once.
- Found while building it: OpenCode's `mcp.add` answer is not fed into the status yet, so on OpenCode a server Nuko adds shows Ready even when it failed to start. Follow-up.
- Accept when: a Bot with one broken server answers "hi"; asked for a task that needs the broken server, it names the tool and stops (eval), and does not use another tool in its place (eval); the chat line appears once per cause; a server killed mid-session shows Failing with its first error line; a secret changed in the vault reaches the Bot's next turn, once the 30-second lookup cache has passed, with no restart by hand; an older client still renders ready and missing.

**6. Fixes in one tap.**

- **Sign in** starts the provider's own flow from the page. **Add** saves a secret to the machine's vault through a new write path; read the current 1Password CLI docs first, and require the same grant that naming a secret needs today. **Try again**, **Remove** and **Ask the Bot** complete the set.
- Web, desktop and iPhone.
- Accept when: a signed-out server becomes Ready after Sign in without a restart by hand, on Claude and on Codex, from the machine and from a phone; an added secret is in the vault, was never written to a log, an event or the Bot's config, and the server using it becomes Ready; a machine without write access says so.
- Found while building it: **Ask the Bot** is not built. The only status it fixes, Program missing, is not set by any check yet.
- Found while building it: Sign in reuses the chat's sign-in, which needs the Bot's live provider session, so a Bot that hasn't run on that provider yet says "Send the Bot a message first". Needs sign-in comes only from the provider's report, so a finished sign-in clears that report on the provider the page checks, and the row reads Ready until the provider reports again. A Bot's sign-in goes to a live session on that provider, not one it last ran elsewhere.
- Found while building it: a live session keeps the servers it opened with, so **Try again** also ends the Bot's provider sessions, through the same path a moved home project uses, which waits for a running turn to end. With messages already queued, the Bot runs those first and picks the server up once its queue is empty.
- Found while building it: 1Password lets two items share a title, and a read by `op://Agent Secrets/<NAME>/credential` fails once they do, so Add lists the vault first and refuses a name already there. The item template uses the category `API_CREDENTIAL` and a concealed field `credential`, which is what `op item template get "API Credential"` returns (op 2.42, service account). Saves of one title run one at a time, so two devices can't both pass that check.

**7. The preview before a switch, and the full list on iPhone.**

- The tools check accepts a provider to check against. The model picker shows the one-line result, including the size warning.
- The iPhone section gets add, remove and the fix buttons.
- Accept when: the preview matches what the next session actually gets, in a test for each status; with everything ready the picker adds no step; iPhone and web show the same rows for the same Bot.
- Found while building it: the size warning is not built. It waits on open question 6, which providers defer tool definitions themselves, so it shows only where it is true.
- Found while building it: the line shows in the web composer, which is also the Bot's page on web and desktop. The iPhone composer's model picker switches without it (follow-up).

### Everywhere the Bot's work runs

**8. Routine runs use the Bot's tools, and workers get what they are handed.**

- Routine runs and heartbeats resolve the Bot's names for their own machine and provider. Outside-event routines get servers and secrets only with **Use the Bot's servers and secrets** on.
- The Bot's launch and delegate calls take an optional list of its own tool names. The Bot rules gain one line: hand a worker a tool only when its task needs it.
- Accept when: a clock routine calls a tool on the Bot's server; a webhook routine cannot until the switch is on; a worker launched without names has none of the Bot's tools, and with names has exactly those; evals cover both rules.
- Found while building it: the Bot rules line is left out. Every wording tried dropped `nuko-bot-launches-change` from about 5/10 to 0/30 on Sonnet 5.5, and the two worker-tools eval cases pass 10/10 with the `botTools` parameter description alone.
- Found while building it: a worker started with `delegate_task` gets its handed tools, but delegated children are not on the Workers board yet, so their handed names show only once they are (follow-up).

**9. Other machines.**

- A peer call returns statuses for a Bot's names on a linked machine. Only names, statuses and skill files cross the link.
- Picked skills copy themselves within the limits. **Set up** and **Fix on** work as described. The machine chips appear. The stand-in's prompt lists what it lacks.
- Accept when, on two test servers linked as [home and standby](home-and-standby.md#three-pull-requests) describes: a routine on the second machine uses a skill that existed only on the first; a server does not start there before Set up and does after; no secret value crosses the link (asserted on the wire); breaking the link shows the last check's age; the stand-in says which tool it lacks.
- Found while building it: the first half has two chips, home and standby. Nothing records which other machines a Bot's routines ran on or its workers got tools on (routines run on the home, and a worker on another machine cannot be handed tools yet), so chips for those wait until that is tracked.
- Found while building it: the peer checks the names in the copy it accepted, on the provider its new threads start on (its default model, else its text generation model), because it gets no thread to read one from. Until the home sends a new copy, the standby answers for the names in the last one. A row there can differ from what a session on another provider there would get.
- Found while building it: the last reply is kept in the home server's memory, so after a home restart an unreachable standby shows no list until it answers once.
- Found while building it: a picked project skill or server lives on the home, so the standby reports it Not found until skill copying (the second half) lands.
- Found while building it: package 9's second half (copying skills to other machines, **Set up**, **Fix on**) waits, because nothing in this version runs the Bot's work on another machine with tools: the standby's stand-in answers without tools, routines run on the home, and workers on linked machines can't be handed tools yet. It needs a decision on which Bot work runs elsewhere with tools.

**10. New Bots start equipped.**

- A home project's skills come along automatically and its servers are offered, in the sheet and on the page. The create tool's confirmation lists tools with their status. A new Bot's first message names what needs you.
- Accept when: a Bot created with a home project uses one of its skills on Claude and on Codex with nothing picked by hand; a skill added to the project later shows up without an edit; the confirmation matches what the new Bot gets.
- Found while building it: a home project skill Nuko can't hand over (its `SKILL.md` links outside its folder, or past the cap of 32) shows on the page as Can't run, with no button and no **Needs you** item, since only the project changes it. Routine runs work in their routine's project and get no home project skills.
- Found while building it: two Codex reviews showed that letting a pick share a home skill's name needed per-session switch-offs and provider exceptions. The model now is: a save refuses a pick whose name a home project skill has ("The home project already has a skill named deploy, and the Bot gets it automatically."), and a clash the project creates later resolves to the home copy, with the pick's row showing Can't run and Remove; the turn's note of missing tools leaves that pick out, since the Bot has the home copy. The exception follows the provider: Claude runs a personal skill over a project one of the same name, so when Claude has its own skill by a home skill's name, picked or not, the home copy shows Can't run ("Your deploy skill from this machine takes its place.") and a machine pick of it stays Ready. A save allows only the exact pick saved before the clash, compared by name and source. The cap of 32 counts only home skills Nuko links or carries; skills the provider loads from the project folder are never counted or switched off. On Claude every name in the home `.mcp.json` is blocked for the session, a picked home server arrives only through Nuko and only once it resolves, and an unreadable `.mcp.json` starts the session with `strictMcpConfig`. Each Claude process reads those names again, from the `.mcp.json` in the folder it starts in, not from the cached lookup. The home project's skill settings apply, not the scratch project's. A turn's notes read a fresh lookup (cached 30 s); the session keeps what it opened with.
- Found while building it: a Bot made from the New Bot sheet starts without a message from the model, so "first message names what needs you" applies to a Bot created from chat; a sheet-made Bot shows the same on its page, in **Needs you**, and as the chat line on its first turn.

### When a provider fails

**11. Provider down, model removed, and an optional backup model.**

- The failure lines from section 8, with **Switch to** showing the tools preview. A Bot's page gets **Backup model**, empty by default. Routines skip with a recorded reason and raise one list item after repeated skips.
- Accept when: with the provider's CLI signed out, the chat shows the line and a one-tap switch that keeps every tool; with a backup set, the next turn runs on it and says so once; a routine whose own model was removed runs on the Bot's model and its row says why.

Packages 1 to 4 answer the two questions that started this: a Bot moved to Codex keeps its skills and servers, and a model change carries its routines along. Packages 5 to 7 make every remaining problem visible and one tap away. Packages 8 to 11 can wait for a decision each.
