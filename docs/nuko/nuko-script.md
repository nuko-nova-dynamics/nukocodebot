# NukoScript: Bots write programs, Nuko runs them

Status: design v2, after review by Gemini 4 Neon and GPT 6.3 Astra. Slice 1 is built behind a per-Bot switch that is off
by default.

## The idea

Baku makes Blender a host for confined programs: an agent writes a psychoscript program, Blender runs it, and the agent
sees only the result. NukoScript does the same with Nuko's own world. A Bot writes a small program once for a job that
repeats or waits. Nuko runs it on every tick in a separate, capped process, with no model. The Bot's model runs only on
the ticks the program cannot settle. The model writes the program, and the host runs it.

## Why this is not `t3_bot_execute` again

The earlier `t3_bot_execute` tool (dropped Dec 8) put a code tool in the model's hot path. The model still ran on every turn and
spent extra calls deciding whether to write a program, so real turns used 5 to 20% more model calls. NukoScript takes the
model out of the hot path: the model runs once to write a program, and after that only on ticks that need it. The metric
is ticks that reach a model, not calls per turn.

Nuko already has several closed "run something without a model" mechanisms: the unchanged-snapshot heartbeat gate, RSI
pre-check recipes (fixed step kinds), waits (eight fixed predicates polled every 30 s), watchers and check-backs. A Bot
cannot extend any of them. NukoScript is one open, confined language that can sit behind all of them.

## Measured baseline (Nico, Dec 8 21:46Z to Dec 13 01:02Z, 99 h)

The database keeps 100 occurrences per routine, so 99 hours is all the history there is. Source: a read-only copy of the
server database on home-server.

|                                               | Heartbeat                         | Hourly mail check |
| --------------------------------------------- | --------------------------------- | ----------------- |
| Settled runs                                  | 71                                | 100               |
| Ended `NOTHING TO REPORT`                     | 37 (52%)                          | 86 (86%)          |
| Unchanged-snapshot gate skips                 | 0                                 | not applicable    |
| Worker model                                  | free-tier opencode and codex Luna | Opus 5.5, high    |
| List-price cost of the quiet runs (estimated) | $34.68                            | $105.85           |

Across both routines, the 123 quiet runs used 108M tokens: $140.53 at list price, about $238 a week. The existing
unchanged-snapshot gate never fired, because the hourly mail check's result is part of the heartbeat snapshot and changes
every hour. That is the opening: the snapshot changes, but not in a way the checklist cares about, and a program can
tell the difference.

## Directions and verdicts

| #   | Direction                            | Verdict                                                                                                             |
| --- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| 1   | Zero-token standing jobs             | Slice 1, heartbeat only, verdict-only programs, shadow first.                                                       |
| 2   | Durable workflows (`waitFor`, `ask`) | Slice 1 ships the engine (park to bytes, resume, tested). The product lifecycle is slice 2, separate from routines. |
| 3   | Dry-run, commit, undo                | Slice 4, narrowed: a static intent batch, a ledger, and undo only for Nuko-owned state with version checks.         |
| 4   | Rules as code                        | Not on `Host.observe`. Later, only if the Rust engine can run policy in one warm process for every MCP call.        |
| 5   | Bot-built UI                         | Deferred. Typed cards come with `ask` in slice 2.                                                                   |

## Host model

### Where a program runs

Never in the Nuko server's process. Each run gets its own Node child process (`nuko-script-worker`), talking to the
server over IPC only. The child runs the program in psychoscript 0.20.0. Every host function is a message to the server,
which does the work as an ordinary Effect with a timeout and returns a copy. This follows the server's existing
`claude-history-worker` pattern.

The single-executable build cannot pass Node flags to a child, so there NukoScript reports itself unavailable and the
routine runs the model as today.

### Caps

| Cap                                     | Value                                                            | Enforced by                                                                                                                            |
| --------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Run time, host waits included           | 5 s                                                              | psychoscript `timeoutMs` (the TypeScript engine counts wall time)                                                                      |
| Hard deadline                           | 10 s                                                             | the server kills the process                                                                                                           |
| V8 heap                                 | 64 MB                                                            | `--max-old-space-size`                                                                                                                 |
| Process memory, `ArrayBuffer`s included | 256 MB RSS                                                       | the server polls `/proc/<pid>/status` (Linux, 25 ms) or `ps` (macOS, 50 ms) and kills the process; an unreadable reading also kills it |
| Address space (Linux)                   | 1.75 GB, about 300 MB resident                                   | `prlimit --as`, so a burst between two polls fails inside the worker                                                                   |
| Headroom (Linux)                        | 768 MB free on the machine and under the server's cgroup limit   | the server checks before starting a worker; otherwise the model runs                                                                   |
| Host calls                              | 100 per run, 4 s each, 512 KB per message                        | server                                                                                                                                 |
| Result                                  | 32 KB; a larger result fails, it is never truncated into a value | server                                                                                                                                 |
| Concurrency                             | 2 programs per server; the rest queue                            | server                                                                                                                                 |
| Snapshot of a parked run                | 256 KB                                                           | `suspend({ maxBytes })`                                                                                                                |

The child runs under Node's permission model with reads of its own code only: no network, no child processes, no file
writes, no addons, no worker threads. Its environment is empty. psychoscript itself gives no ambient I/O, no `eval` and
no prototype mutation; the permission flags are a second wall. A runtime that refuses the flags (Electron's Node may)
is detected once and the flags are dropped, with a warning in the log.

The safety guarantee is the process boundary, not the engine. Neither psychoscript engine can interrupt a regular
expression match (psychoscript issue #320 measured a 10.3 s block from `/(a+)+$/`; the Rust README lists the same), so
both need a process the server can kill. The Rust engine (0.9.0) is the planned upgrade for exact heap accounting and a
deterministic step budget, behind the same IPC protocol.

### Hostile programs (tested)

`apps/server/src/nuko/script/sandbox.test.ts` runs each against the real worker and checks the server's own event loop
never stalls past 500 ms:

| Program                           | Stopped by                        |
| --------------------------------- | --------------------------------- |
| `while (true) {}`                 | time limit                        |
| a loop pushing 1 KB strings       | V8 heap cap                       |
| a loop filling 1 MB `Uint8Array`s | the server's RSS poll             |
| `/(a+)+$/` on 40 a's and a b      | the server's kill at the deadline |
| a 200 KB result                   | refused, not truncated            |
| a host-call flood                 | the call cap                      |

## Slice 1: heartbeat programs

### What a program can do

A heartbeat program is the body of an async function. It gets:

```ts
nuko.snapshot(); // the structured HeartbeatSnapshot the model gets as text, sent with the run
nuko.state.get(); // its own JSON memory between ticks, up to 64 KB
nuko.state.set(value);
return null; // nothing for the model on this tick
return "anything else"; // run the model as today
```

It cannot report, send, wake, approve, merge or launch anything. Its only effect is whether the model runs this tick,
and its state. That makes the gate question simple: a program can hide a finding (the risk the rules below manage), but
it cannot create an action or put text in front of a Bot or the owner.

### When its "nothing" stands

In `routineLaunches.prepare`, after the existing gates and before a worker thread is chosen, the server runs the program
and records a tick. The program's "nothing" skips the model only when all of these hold:

1. The Bot is in `NUKO_SCRIPT_BOTS` (thread ids or `*`), and the fire is scheduled, not "Run now".
2. The program was saved for the routine's current checklist (a hash of the prompt). An edited checklist stops it.
3. The routine runs the default heartbeat checklist. A custom checklist can ask for checks the snapshot lacks (Nico's
   runs `instabox ls`, `gh pr list` and `op`), so a program for it runs only in shadow until slice 2's probes.
4. The server judges the snapshot complete: the same checks the unchanged-snapshot gate uses (every project's pull
   requests read in full, no goal with a `verifyCommand`, worker list not truncated, linked machines and pull requests
   read without error, the last heartbeat neither failed nor left a gap), and also no failed read inside the snapshot, no
   hidden open work, no truncated pull request list, and no goal with written criteria the snapshot cannot check. The
   program does not decide this.
5. This version of the program has run in shadow next to the model on at least 10 ticks where both found nothing, with zero misses. A miss is a
   tick where the program said nothing and the model reported attention. One miss stops promotion for that version.
6. A random 1 in 12 of those ticks still runs the model (an audit tick), so drift keeps being measured.

Otherwise the model runs as today and the program's verdict is recorded next to it; when the run settles, the model's
result is written to the same tick (inside `settleOccurrence`'s transaction). A program that fails three times in a row
is turned off. A skipped tick uses the existing skip path, the same one the unchanged-snapshot gate uses.

### How a Bot writes one

`t3_bot_routine_program` (`status`, `set`, `clear`), listed only to a Bot whose switch is on, so no other Bot's tool list
grows. `set` compiles the source in the worker and refuses one that does not compile. The Bot writes it once; the tool
says so and does not belong on ordinary turns.

### Storage

| Table                  | Holds                                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nuko_script_programs` | task id, Bot, source, version, prompt hash, state, consecutive failures, why it was turned off                                                                      |
| `nuko_script_ticks`    | occurrence, version, mode (`shadow`, `on`, `audit`), verdict, whether evidence was complete, failure, wall time, host calls, and the model's result once it settles |

## Slice 2 and later

- **Probes and mail reads** (slice 2). Nico's checklist needs data outside the snapshot: `gh pr list` for two repos,
  `instabox ls`, `op service-account ratelimit`. The mail check needs Behest reads. Each becomes a fixed, read-only host
  function the server runs with its own credentials, scoped to the Bot. Because programs return only a verdict, mail
  content read by a program never reaches a model on a quiet tick.
- **Durable waits as a product** (slice 2). "Wake me when these six workers settle, once": a Bot-started program that
  parks to bytes while it waits. Every outstanding wait is stored with environment, thread and run identity; the server
  re-checks after parking (closing the settle-before-park race) and on a polling sweep that does not depend on settle
  events (startup failures and linked machines emit none locally). Resumes are claimed with a lease and fenced by
  program version and state revision. `ask` parks on a card the same way. The engine for this is in slice 1 and tested:
  a run waiting on `nuko.wait.thread` parks to bytes with no process left and resumes when the wait is ready.
- **Counterfactual replay** (slice 3, from Astra). Record each tick's inputs, bounded and redacted, so a Bot can fork a
  program from a past tick and show which checks would have caught an incident earlier before proposing a change.
- **Intents** (slice 4). A static batch of intents, previewed, committed through `McpServer.callTool` with the same gates
  and an exact-plan approval, a ledger per intent, destination idempotency before any retry, and undo only for
  Nuko-owned state when nothing changed it since.

## What the reviews changed

Both reviewers got the same brief and design v1, without seeing each other's answer.

| Finding                                                                                                                                       | From                            | Change                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| A quiet result does not prove a routine did no work: a worker can do maintenance and still end NOTHING TO REPORT                              | Astra                           | Slice 1 covers the heartbeat only, which is read-only by its own instructions. Custom routines need a read-only check first.   |
| A threadless occurrence breaks the scheduler, recovery and `lastResult`                                                                       | Astra, Neon                     | No new occurrence lifecycle: a program's "nothing" uses the existing skip path, and every other tick runs the model normally.  |
| A program could return nothing exactly when evidence is incomplete                                                                            | Astra                           | The server decides completeness, with the unchanged-snapshot gate's checks.                                                    |
| Reports are an action and injection channel (`now: true`, raw thread text in the Bot's context, notification escalation)                      | Astra, Neon                     | Programs return a verdict only. No reports, no urgency, no text reaches a Bot. Typed findings wait for a later slice.          |
| Durable waits miss settles between "not yet" and park, cannot index several waits, do not see linked machines, and clash with recurring ticks | Astra, Neon                     | Waits leave routine ticks. Slice 1 ships and tests the park/resume engine only; the lifecycle is slice 2 with the fixes above. |
| `--allow-worker` lets a worker thread start without the permission model                                                                      | Neon (reproduced on Node 26.14) | The memory watchdog moved out of the child into the server. No worker threads in the child.                                    |
| The TS engine's `timeoutMs` counts host waits, and `maxOutputBytes` truncates a result into a string                                          | Astra, Neon                     | One 5 s budget that includes host waits, host calls capped at 4 s, and an oversized result fails instead of becoming a value.  |
| Unbounded stderr and IPC messages                                                                                                             | Astra, Neon                     | stderr keeps a 4 KB tail; every IPC message is capped at 512 KB.                                                               |
| 20 replays and every 12th tick cannot establish fidelity; a Bot must not accept its own misses                                                | Astra, Neon                     | Promotion comes from live shadow ticks (10, zero misses), audits are random, and there is no `acceptMisses`.                   |
| Measure net savings against the existing gates before betting                                                                                 | Astra, Neon                     | Baseline measured (above); the replay below measures savings on recorded runs.                                                 |
| `Host.observe` cannot gate ordinary MCP calls                                                                                                 | Neon                            | Direction 4 is no longer built on it.                                                                                          |
| Use Rust labels for taint tracking; ship sweeps to peers                                                                                      | Neon                            | Recorded as future work.                                                                                                       |

## Replay on recorded runs

The harness is on branch `t3/nuko-script-replay` (`apps/server/scripts/nuko-script/`). Programs were written from the
routine prompts and the oldest 30% of runs only, frozen, then run once on the newest 70%, ticks in order, state carried
between ticks, every run in the real sandbox. Reads the program needs outside the snapshot (`gh pr list`, `instabox ls`,
`op`, mail lists) were answered from what the worker recorded in that run; a read it did not record fails, and the
program then asks for the model.

|                                              | Heartbeat                                                                      | Mail check                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------- |
| Test ticks (model attention / nothing)       | 50 (23 / 27)                                                                   | 70 (12 / 58)                                      |
| Program "nothing", model agreed              | 1                                                                              | 28                                                |
| Misses (program nothing, model attention)    | 1 (a 7-day-stale goal the model re-reported)                                   | 1 (a non-payment notice the payment words missed) |
| Program failures                             | 22, `too-large` state (a bug in the program; every one fell back to the model) | 0                                                 |
| Program wall time, median / p95              | 288 / 425 ms                                                                   | 263 / 284 ms                                      |
| With the promotion rule: skipped ticks       | 0 (never promoted)                                                             | 25 of 70 (3 audits)                               |
| With the promotion rule: savings (estimated) | $0                                                                             | $24.48 over 69 h, about $59 a week                |

What this says:

- The mail check is the routine where NukoScript pays: 86% quiet, on Opus, and mostly mail a rule can classify. It needs
  slice 2's mail read before it can run live.
- The heartbeat result is a lower bound. 39 of 50 test ticks had no recorded `instabox ls` output, so the program asked
  for the model; live probes would answer every tick. It also shows the promotion rule working: one miss on the 7th
  tick stopped promotion for that version.
- Ground truth is one model run per tick, and it is noisy (the heartbeat ran on two models and re-reported items it had
  already reported). One miss in 12 attention ticks has a wide interval.
- The replay found a sandbox bug: run from source, the worker could not start under Node's permission model, and the
  first fallback dropped the flags. Fixed: the worker gets the package reads Node needs, and the flags are dropped only
  when the runtime rejects them as unknown. A test checks the model is on.
