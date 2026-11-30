# 1. Bots live natively in Nuko, a private build of T3 Code

Date: 2026-11-28
Status: accepted (Julio, grilling rounds 1 to 4; answers in `docs/grilling/t3-bots/answers/`)

## Context

Nico ran on Hermes Agent. On 2026-11-28 he became a chief of staff there, with a task board, a check-in, specialist bots and a memory stack. The same day Julio rejected Hermes as the place he works with his bots: he dislikes its phone and desktop apps, finds the setup not his, and already lives in T3 Code. He wants everything in one app.

T3 Code (MIT) had an upstream branch, `feat/coordinators-v2`, that introduced Bots: a named conversation that never closes, hands work to threads, and asks the person only what is theirs. That branch lacked a hierarchy, shared memory, routines and per-bot notifications, and it forbade a bot from doing anything itself. T3 Code closes outside feature pull requests, so nothing we add can go upstream.

## Decision

Build Nuko: our own build of T3 Code with bots as a first-class thing, run beside the official app.

- Base it on T3 Code's Bots branch and add what Julio's meaning of a bot needs (see `GLOSSARY.md`): a chief and a reporting chain of any depth, bot memory plus shared memory, routines, a home and a standby machine per bot, one list of what needs Julio, and notifications he controls.
- Where upstream's design and Julio's definition disagree, his wins. Known cases: a bot does what its own tools cover itself, and only project work goes to a thread (Grok Bot's rule, which Nuko first copied: more than two rounds of tool use goes to a thread), and all bots share one memory.
- Hermes is not the engine. What it did well is copied or reused: the memory services run on their own and are reused; the approval rules, the routing of coding work to threads and the behavior tests are carried over as design.
- The family, PWNS and Jaqueline WhatsApp bots, the ADP jobs and Nico's Telegram, Discord and WhatsApp channels stay on Hermes untouched.
- Nico is the chief in Nuko. He keeps the name and starts clean: new instructions, the shared memory, and his old memory as a searchable archive.
- Keep up with upstream every night at about 4 AM when idle. A failed catch-up gets one automatic repair attempt; otherwise yesterday's build keeps running and the chief reports it.
- Our additions live in their own files, attached to upstream code at as few points as possible.
- Ship our own iPhone and desktop apps named Nuko and run our own notification relay.

## Alternatives considered

- **Keep Hermes as the engine and show Nico in T3 Code as an outside agent.** Cheapest, no fork. Rejected by Julio: the goal is one app and bots that are native there, not a window onto Hermes.
- **Build bots from T3 Code's main line, ignoring the Bots branch.** Safe from upstream rewrites of that branch, but re-does about 11,000 lines of screens and plumbing and collides with upstream when their Bots ship.
- **Wait for upstream to ship Bots.** No release date, and their design lacks the hierarchy, shared memory and routines.
- **Uplink Room as the home for bots.** It has no iPhone app, no phone notifications, and was designed not to run agents.

## Consequences

- We carry a fork of a project that moved about 10,000 commits in eight weeks, on top of a branch that has already been rewritten once. The nightly catch-up and the separate-files rule exist to keep that affordable.
- The iPhone app needs our own bundle id, notification key and relay; the official app cannot show our bots.
- Nuko's data is separate from the official app's. A machine moves over fully only when Julio says so.
- Work done on Hermes on 2026-11-28 for coding and approvals keeps running and gets no more investment.
