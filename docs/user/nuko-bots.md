# Nuko: chief, titles and who reports to whom

Nuko adds a reporting chain to [Bots](./bots.md). It is separate from a Bot's workers: a Bot still
runs its own threads, and reporting only says which Bot answers to which.

## Set it up

On a Bot's page (the panel beside its chat on web and desktop, its page on mobile):

- **Title**: a label you give the Bot, such as "Head of security". It shows after the Bot's name in
  the sidebar and on the home screen. It carries no powers.
- **Chief**: turn this on for the one Bot at the top. Only one Bot can be the chief; turn it off on
  the current chief before you pick another.
- **Reports to**: the Bot this one answers to. Leave it on the chief to have it report to the chief.
  A Bot cannot report to itself or to a Bot that reports to it.

Bots are listed as a tree: the chief first, each Bot under the one it reports to.

## Archiving and restoring

While a Bot is archived, the Bots that reported to it report to the chief. They go back under it
when you restore it.

Restoring a Bot never breaks the chain. If another Bot became chief meanwhile, the restored Bot
comes back as an ordinary Bot. If whom it reported to is gone, or now reports to it, the restored
Bot reports to the chief instead.

## What the Bots do with it

Each Bot sees its title, whom it reports to and who reports to it. A Bot hands work in another
Bot's area to that Bot and reports up to the Bot it answers to, with ordinary messages between their
chats.

You name your Bots and give their titles; a Bot never renames itself. A new Bot asks you what it
looks after. If you named it when you created it, it keeps that name; otherwise it also asks what to
call it. If you picked its look when you created it, it keeps that look; otherwise it picks one that
fits its job.

You can ask a Bot for a new Bot. It asks you a few questions and what to call it, restates the job,
and creates the new Bot only after you say yes, in reply to your own message. The new Bot reports to
the Bot that created it. Only you archive a Bot.

## Projects

A Bot's page has a **Projects** section: the projects it looks after. Add one with the plus button,
from any machine you are connected to, and remove one from its row. A project can be on several
Bots' lists, and a Bot can have none. The list hands out no ownership: any Bot can still work in any
project.

The Bots use the list to route work. A Bot starts work in a project on its own list. For any other
project it asks which Bot looks after it and hands the work to that Bot; when no Bot does, it does
the work itself and tells you so. You can also ask a Bot in chat to add or remove a project on its
own list, and ask the chief to change another Bot's. A Bot adds a project only if it can find it,
on its own machine or on a linked one.

The plus button opens a search over the projects of every connected machine: type part of a
project's or a machine's name. A project's settings page shows which Bots look after it. A listed
project that was deleted shows as gone, and one on a machine you are not connected to shows as not
connected; both can be removed.

## Home project

A Bot can have a **home project**: a project on the machine the Bot runs on. The Bot then works in
that project's folder. It reads the project's files directly, including every folder of a
multi-repo project, and follows the project's own agent instructions (`CLAUDE.md`, `AGENTS.md`). It
still sends every change to the project's files to a worker in its own worktree, with review.

Pick one when you create the Bot (**Home project** in the New Bot form), or later in the **Home
project** section of its page, on web or mobile. Remove it there to send the Bot back to a scratch
folder. You can also ask a Bot to create a new Bot with a home project. A Bot has none unless you
give it one.

Change the home while the Bot is idle: a Bot in the middle of a turn refuses the change. The new home
applies from the Bot's next turn. If the project is deleted or its folder is gone, the Bot works in
a scratch folder until it is back, and so does the Bot's stand-in on a standby machine. Deleting
the home project, or changing its folder or its extra folders in the project's settings, applies
from the Bot's next turn too.

The home project is separate from the **Projects** list: giving a Bot a home does not add it to the
list, and the list still decides which Bot looks after which project.

## Skills & tools

Every session on a machine gets that machine's own skills and MCP servers. A Bot can also have its
own: skills and servers from the machine, skills from one of its projects, MCP servers from a
project's `.mcp.json` or Nuko's MCP settings, and the names of secrets those servers need. "From the
machine" means any provider's setup there: a server defined only in Claude's config still reaches
the Bot after you move it to Codex, and the reverse. Skills work on every provider: where the
provider can't load a skill's folder by itself (Codex, OpenCode, Cursor and ACP agents, for a skill
outside their own folders), Nuko lists it in the Bot's turn and the Bot loads it when a task fits.
A skill marked for you to start (`disable-model-invocation`) stays off that list and loads when you
name it. Settings only Claude applies, such as `allowed-tools`, do nothing on the others, and the
skill's row says so. Nuko reads the
definition where you made it and adds it to the Bot's session, so a later change there reaches the
Bot too. A Bot stores names only. The machine that
runs its session looks each name up when the session starts, and fills each secret in from its own
1Password vault **Agent Secrets**, the vault secrets-env saves to. Secrets are never copied between
machines.

Pick them in the **Skills & tools** section of the Bot's page, on desktop, web or iPhone: **+** (on
iPhone, **Add a skill, MCP server or secret**) lists the skills and servers on the Bot's machine and
in its projects, and typing an uppercase name such as `LINEAR_TOKEN` adds a secret name. To take a
name off, use the **×** on its row, or **Remove** on iPhone; every row has it, even one that needs a fix. Every device shows the same rows in the
same order. Each row shows one status, such as Ready, Needs sign-in, Needs
secret, Failing, Not found or Can't run on Pi, with the reason under it, and **Check again** looks
once more. You can also ask the Bot in its chat, or give a new Bot its tools when you ask another
Bot to create it.

A Bot with a home project also has that project's skills, with nothing to pick: those in its
`.claude/skills` and `.agents/skills`, on every provider. They show in their own group, **From the
home project**, and follow the project: a skill added there later shows up by itself, and changing
the home changes the group. To drop one, change the home project. You can't also pick a skill with
the name of one in the home project, since the Bot already has it. The project's MCP servers are only offered, since a server carries access to an
account: the page shows **Add linear**, **Add sentry** for each one the Bot doesn't have, and nothing
starts until you tap one. The New Bot form shows the same once you pick a home project.

When another Bot creates a Bot for you, it tells you the new Bot's tools with the same statuses its
page shows, and which ones need you. A new Bot whose tools need you says so at the end of its first
message.

A row that needs you also has one fix button, on desktop, web and iPhone:

- **Sign in** (Needs sign-in) signs the server in through the Bot's provider, the way the sign-in
  button in a chat does: approve in your browser, then paste back the address it lands on. It needs
  the Bot's session to be running, so if the Bot hasn't run on that provider yet, send it a message
  first. The row turns Ready once you finish.
- **Add** (Needs secret) takes the value in a private field and saves it to the Bot's machine, in its
  1Password vault **Agent Secrets**. The value never goes into a chat, a log or the Bot's settings.
  The machine's 1Password service account needs write access to that vault; 1Password sets that
  only when the service account is created, so if it can't write, the row says so and you add the
  secret in 1Password instead. Nuko won't save over an item that already has that name. An MCP
  server that needs one of the Bot's secrets offers the same **Add** for that secret.
- **Try again** (Failing) starts a server Nuko left out, or looks a name up again. The Bot's next
  message starts a new session that has it; if the Bot is in the middle of a turn, that turn
  finishes first.
- **Remove** (Not found, Can't run) takes the name off the Bot.

Adding a secret needs the same permission as naming one.

Before a Bot moves to another provider, you see what happens to its tools. When you pick a model
on another provider in the Bot's composer, Nuko checks its tools there first and changes nothing
until you decide. If every tool works there, the switch goes ahead with no extra step. If not, one
line above the composer says how many work and names the first one that needs you, such as "6 work,
sentry needs a sign-in on Codex"; tap **Switch** to go ahead anyway, or **Cancel** to stay. You fix
the rest on the Bot's page after the switch. Picking another model on the same provider never
checks, since a Bot's tools don't depend on the model.

A Bot's workers get none of these unless the Bot hands them over. When it starts a worker, it names
the tools that task needs, and the worker gets exactly those; a worker the Bot launched shows
which on its row in the Bot's **Workers** list. Workers read code, issues and web pages, and text there can try to
steer them, so a task that needs no account of yours never gets one. Workers still get everything
their machine and project give every session.

If a name is missing on the machine, the Bot still answers, without it. Its chat says once which
one and why, its page shows the reason, and the Bot appears in **Needs you** (in the list only, with
no notification). When a task needs a missing one the Bot says so and stops instead of working
around it. Fix them on that machine, or remove the names. A server that fails to start three times
in a row is left out of the Bot's sessions until you tap **Try again**. Change them while the Bot is idle: a
Bot in the middle of a turn refuses an edit from its page, and a change the Bot makes itself applies
once it has no turn running. A stand-in on a standby machine answers without the Bot's own tools, as it answers
without its other tools. It knows which ones the Bot has at home, so when your message needs one it
says it can't reach that tool from the standby instead of guessing.

A Bot with a standby shows a row of machines at the top of **Skills & tools**: its home, then
**Standby:** and the standby's name. Tap the standby to see the same list as that machine sees it,
checked over its link with your setup there, once the standby has accepted the Bot's copy. Until
then it says to approve the Bot in Settings, Environments on the standby. You add, remove and fix
tools only on the home machine for now.
The standby's list says when it was checked; it is checked again when you open it, not on a timer.
If the standby can't be reached, the list keeps its last answer and says when that was; the Bot's
home remembers it until it restarts.

A few limits:

- A `${NAME}` in a project's `.mcp.json` is filled only from the Bot's own secrets, and a secret
  may appear only in a header or an environment value, never in a URL, command or argument.
- A server that signs in with OAuth reuses an existing sign-in on the machine only under the same
  name and URL it was signed in with, and each provider keeps its own sign-in: a server you signed
  in to in Codex needs a sign-in on Claude too.
- Nuko reads servers from Claude's, Codex's and Cursor's own config. A Codex server that sets a
  working folder or gets its headers from a helper command stays Codex-only.
- A Bot's own MCP servers load on every provider except Pi, which takes none, and OpenCode 1.x
  attached to a server Nuko didn't start; there its turn stops and says so.
- Giving a Bot a new secret name needs a device that can manage providers and secrets.

## Needs you

Above the Bots, **Needs you** lists what waits on you across every Bot, newest first: approvals,
questions, guest messages, and messages from a Bot you have not read, including a new Bot's
first message. Each row names the Bot. Opening a row opens
that Bot's chat, where you answer it.

## What notifies you

Each Bot has a **Notifications** section on its page. For each kind of thing it can bring you, pick
**Notify** (a notification and Needs you), **List only** (Needs you, no notification) or **Off**
(neither):

- **Messages**: what the Bot tells you. A routine's results reach you this way.
- **Questions** and **Approvals**: these never go below List only, so nothing waiting on you is
  hidden. A worker's question is listed as soon as it is asked. A worker's approval goes to its Bot
  first. It reaches you once the Bot asks you about it, at once when it asks for a person (an app,
  or Nuko itself), or when the Bot has not handled it within three minutes.
- **Routine approvals**: a routine change that waits for your OK. List only unless you change it.
- **Failed nights**: shown on the chief only, for its report of a failed nightly update.

**Quiet hours** turn Notify into List only between the start and end you pick, in the time zone
shown. A Bot with nothing set behaves as before.

You can also tell a Bot in its chat, such as "keep your routine results in the list, no
notifications". It changes only what you asked, and only when your own message asks. The chief can
change another Bot's settings the same way.
