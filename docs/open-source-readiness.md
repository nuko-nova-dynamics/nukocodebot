# Open-source readiness

Status on 2026-12-12: Nuko is not ready to publish. This page lists what still blocks it and what the six preparation workers cover. It does not publish anything or change visibility.

Licence: the T3 Code MIT licence and its copyright line in `LICENSE` are upstream's and stay unchanged. Trademark rules in `TRADEMARK.md` also stay unchanged.

## What this slice did

The files changed in this slice are 22 Markdown files under `docs/`, `scripts/nuko/`, and `evals/mcp-tool-use/` (plus this page). No `AGENTS.md` / `CLAUDE.md`, `.github/` file, or repo config file changed in this slice; those were scanned and needed no prose scrub. Prose was scrubbed of the owner's name, client and business names, machine names, and internal URLs and IDs. Prose now says "the owner", "the memory host", or "the local build host" where a private name stood. Absolute `/home/...` worktree links in research reports became repo-relative links. Private-repo PR/issue links and handout publish links became plain text (`#607`, report title). The iPhone runbook's bundle IDs, team seed, and App Store Connect app ID became placeholders (`<bundle-id>`).

Exact code identifiers were kept because docs must stay accurate: `NEEDS JULIO NOW` / `ROUTINE_NEEDS_JULIO_NOW`, `nukoIsJulioMessage`, `typedByJulio`, `julioTurnsOnly`, `julioMessages`, `DREAM_MIN_JULIO_MESSAGES`, `aboutJulioBudgetChars`, `workerJulioNote.ts`, `nukoWorkerJulioLine`, `onlyJulio`, `forJulio`, `setBy` value `julio`, and the approval classifier's `julio` class. Those are in "Needs a decision" below. `nukoWorkerOwnerNote` was renamed in the server slice (formerly `nukoWorkerJulioNote`); the file `workerJulioNote.ts` and `nukoWorkerJulioLine` keep their names pending that slice's migration.

## What still blocks open-sourcing

- Source code and tests still name the owner, clients, and machines (workers 2 to 5). Docs alone do not make the repo publishable.
- CI workflows under `.github/workflows/` were not touched here; the regression-guard lead is changing them. A private-value scan of those 30 files found no owner name, machine name, or private org string in the checked names (see the scan note in the PR). They still need a full review before any publish.
- Private-repo links in scrubbed docs became plain `#NNN` text. They do not resolve anywhere until someone re-adds links after a publish decision (or drops the numbers).
- Bundle IDs, signing team seed, App Store Connect app ID, and TestFlight group name are placeholders in the iPhone runbook. A publisher must supply their own.
- Instabox worker snapshot `nuko-worker` has no member-ready recipe yet (see `docs/nuko/getting-started.md`), so box features cannot be reproduced by a new owner as documented.
- Internal hosts and addresses in setup docs (`scripts/nuko/README.md`, `scripts/nuko/box-services/README.md`, `docs/nuko/instabox-workers.md`) are now generic ("the memory host"). A new owner must substitute their own hosts, users, Tailscale grants, and IPs; the docs no longer give a copy-paste private setup.

## What the other five workers cover

This is slice 6 of 6 (docs and config). The other slices, per the brief:

- Worker 1: CI regression guard (`.github/workflows/` changes in flight; not part of this slice).
- Workers 2 to 5: source code and tests across the monorepo apps and packages. Names are not listed per-file here because each worker owns its slice; this page only asserts that source/tests remain blocked until they land.

No worker in this slice edited source, tests, or workflows.

## Needs a decision

1. **Code identifiers that spell the owner's name.** `NEEDS JULIO NOW` marker and `ROUTINE_NEEDS_JULIO_NOW`, `nukoIsJulioMessage`, `typedByJulio`, `julioTurnsOnly`, `julioMessages`, `DREAM_MIN_JULIO_MESSAGES`, `aboutJulioBudgetChars`, `workerJulioNote.ts`, `nukoWorkerJulioLine`, `onlyJulio`, `forJulio`, `JULIO_OWNER`, `setBy: "julio"`, and the approval classifier's `julio` class. Renaming them changes stored values, prompts, or persisted schema and needs a code slice with migration/test coverage. Docs keep them verbatim so they stay accurate.
2. **Eval runner default owner.** `evals/mcp-tool-use/run.ts` defaults `--owner-name` to the owner's name and `--owner-pronouns` to `he`. The README no longer states the name, but the default in code is unchanged (source slice).
3. **Migration that seeded the owner name.** `docs/nuko/getting-started.md` kept the December 10, 2026 migration sentence in generic form (eligible pre-setting installs are set once to a fixed legacy name). Whether to keep that migration behavior for new owners is a code/product decision.
4. **Private-repo links flattened to `#NNN`.** BACKLOG, LEDGER, and instabox-workers tables now show plain PR numbers. Decide whether to re-link them to a public repo after a publish decision or drop the numbers.
5. **Signing identifiers.** The iPhone runbook's bundle IDs, team seed, and App Store Connect app ID are placeholders now (their current values were removed from the runbook). Decide the public bundle ID and account before documenting a publishable build. The same bundle prefix appears as a launchd label in the host-operations and T3 Connect docs; code/installers that create those labels must change together with the docs.
6. **Machine/host setup docs.** Memory-host, Tailscale grant (`tag:agentbox` to one IP/port), instabox snapshot ID, and public IPs were genericized. Decide how much private setup detail a public runbook should carry.
7. **Workflow private values.** `.github/workflows/` was scanned, not edited. Confirm job names, cache keys, and secrets names there are safe to publish or rename them in the workflow slice.
8. **Catch-up prompt is a runtime input — pending wording change.** `scripts/nuko/catch-up-prompt.md` is installed by the maintenance updater (`scripts/nuko/maintenance.ts`) and read by the catch-up routine (`apps/server/src/nuko/catchUpRoutinePrompt.ts`). The one-line owner-name wording change made in an earlier draft of this PR was reverted: the file now matches `main` byte for byte. The change is pending, not applied — it needs its own prompt change with the catch-up eval cases (`evals/mcp-tool-use/cases/nuko.ndjson`, `nuko-catch-up-clean` / `nuko-catch-up-conflict`) and a live-model check, coordinated with the lead currently changing the catch-up. Dry runs reached the model request; live model behavior with the new wording remains unverified.
9. **Config values code reads.** No config value in this slice was changed if running code reads it. `package.json` has no repository/author/homepage fields to scrub. If source workers rename identifiers above, config and docs must change together.
