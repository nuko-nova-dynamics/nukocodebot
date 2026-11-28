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
looks after and what to call it.

You can ask a Bot for a new Bot. It asks you a few questions and what to call it, restates the job,
and creates the new Bot only after you say yes, in reply to your own message. The new Bot reports to
the Bot that created it. Only you archive a Bot.

## Needs you

Above the Bots, **Needs you** lists what waits on you across every Bot, newest first: approvals,
questions, guest messages, and messages from a Bot you have not read, including a new Bot's
first message. Each row names the Bot. Opening a row opens
that Bot's chat, where you answer it.
