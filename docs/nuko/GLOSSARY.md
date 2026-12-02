# Chief of staff

Julio's always-on bots: who they are, how they relate to each other, and how their work is organized.

## Language

### Who does the work

**Bot**:
A named, always-on agent with a role, that Julio talks to in one chat that continues forever. Julio names it. It has its own memory and its own routines.
_Avoid_: Agent (too broad), assistant, coordinator, profile

**Chief**:
The one bot at the top: every other bot reports to it, directly or through others, and it is the default one Julio talks to.
_Avoid_: Main bot, orchestrator, primary

**Reports to**:
The bot another bot answers to. Every bot except the chief reports to one bot, and the chain can be as deep as needed.
_Avoid_: Parent, owner, manager of

**Title**:
A label Julio gives a bot to say what it is in the company, such as "Head of security". Titles are his to choose and carry no built-in powers.
_Avoid_: Captain, specialist, level, rank, role type

**Home**:
The machine a bot normally stays awake on. A bot works on every machine from its home.
_Avoid_: Host, server, owner machine

**Standby**:
A machine Julio picks to run a bot while its home is off, until the home comes back.
_Avoid_: Backup server, replica

### How work is organized

**Project**:
A body of work a bot looks after. A bot may have several projects or none.
_Avoid_: Workspace, repo (a project may contain no repository)

**Home project**:
A project on the bot's home machine whose folder the bot works in, so it reads that project's files and instructions directly. Changes to its files still go to threads. Optional; a bot without one works in a scratch folder, and so does its stand-in on a standby.
_Avoid_: Home (that is the machine), workspace, owned project

**Skills & tools**:
The skills, MCP servers and secret names a bot has on top of its machine's own, stored as names and looked up on whichever machine runs its session, in any provider's setup there. A name missing there is left out of the session, and the bot is told. A bot with a home project also has that project's skills, with nothing picked; the project's MCP servers are only offered. A bot's workers get only the names it hands them when it starts them.
_Avoid_: Toolset, plugins, connectors

**Goal**:
A lasting aim on a bot's list, with a priority and maybe a due date, that the bot works toward until it is done. Work the bot has already started is open work, not a goal.
_Avoid_: Task, todo, backlog item

**Thread**:
One piece of work with a start and an end, inside a project. A bot starts threads; a thread is never a bot.
_Avoid_: Chat (reserved for a bot's one continuing conversation), session, run

**Routine**:
A standing job that belongs to a bot and starts by itself: on a clock, on an outside event, or when another bot hands it work.
_Avoid_: Cron job, scheduled task, automation

### What bots know

**Bot memory**:
What one bot has learned and done, kept over time and recalled by meaning, not a single notes file.
_Avoid_: Notes, MEMORY.md

**Shared memory**:
What every bot should honor: Julio's decisions, standing preferences and agreed conventions. Every bot reads it.
_Avoid_: Global notes, common memory
