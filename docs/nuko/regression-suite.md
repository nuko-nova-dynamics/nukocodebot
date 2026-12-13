# Regression suite

Nuko keeps a test for every bug it has fixed and does not want back. These tests run on every pull request, on every push to `main` (including the nightly upstream catch-up merge), and before each batched release. A lint rule and a deletion guard keep them from being skipped, emptied or deleted quietly.

## What counts as a regression test

A file named `*.regression.test.ts` (or `.tsx`). Server ones live in `apps/server/src/nuko/regression/<area>/`. Other packages keep the suffix next to their code. The runner finds every tracked file with that suffix, so a file is in the suite as soon as it is committed.

## Conventions

- Every `it`/`test` title starts with the fix PR number or a fix commit's short SHA: `it("#563 keeps the approval card after a restart", ...)`.
- Directly above each test, or above its `describe`, one comment line links the fix:

  ```ts
  // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
  it("#563 keeps the approval card after a restart", () => { ... });
  ```

- A test for a bug that is back on `main` is a known failure. It uses `it.fails`, says "known failure" in its title, and has this comment instead:

  ```ts
  // Known failure: regressed on main; originally fixed by #580 https://github.com/nuko-nova-dynamics/nuko/pull/580
  it.fails("#580 known failure: drops the queued message", () => { ... });
  ```

  `it.fails` passes while the bug is there. When someone fixes the bug it fails, which tells them to turn it back into a plain `it` with a `Regression for` comment.

- Banned in regression files: `.skip`, `.only`, `.todo`, `skipIf`, `runIf`, `xit`, `xtest`, `xdescribe`, `fit`, `describe.skip`, empty test bodies (`() => {}`, `() => Effect.void`, an empty `Effect.gen`), and tests that never call `expect` or `assert` (helpers named `expect…`/`assert…` count).

## Running the suite

```sh
vp run nuko:regression                                  # run every regression file, print counts
vp run nuko:regression -- --report regression.json      # also write the counts as JSON
vp run nuko:regression -- --post-status <full sha>      # also run the deletion guard and post nuko/regression-suite
```

The runner (`scripts/nuko/regression-suite.ts`) runs the files with `vp test run` from the repo root, so each file runs in its package's Vitest project. It prints passed, failed and known-failure counts and the name of every known failure. It fails when any test fails, a file errors outside a test, a test is skipped, or no regression file exists at all. `--post-status <full sha>` posts `success` or `failure` through `gh api --hostname github.com repos/<owner>/<name>/statuses/<sha>`, where `<owner>/<name>` is the checkout's repository as `gh repo view` resolves it with `GH_REPO` and `GH_HOST` ignored; the waiver is checked against that same repository. `--pr` takes only a PR number or a github.com PR URL. It refuses unless the checkout is exactly that commit with no uncommitted or untracked changes, checked before and after the run, and it also runs the deletion guard against `--guard-base` (default `origin/main`) with the live PR body from `gh pr view` (`--pr <number or URL>` selects the PR from a detached checkout. Head, body and URL come from one `gh pr view` read, and the body counts only when that PR is in the checkout's own repository and its head is the commit: a `--pr` that is not stops the status, and without `--pr` such a PR contributes no waivers. A `NUKO_PR_BODY` in the shell is ignored), so the status the merge gate reads fails on an unwaived deletion even while CI is off. A status is a record of one run: removing a waiver after it posted does not withdraw it, so post again after editing waivers.

The JSON report has `ok`, `files`, `ranFiles` (the paths Vitest reported, which the nightly catch-up checks cover every tracked regression file), `passed`, `failed`, `knownFailures`, `skipped`, `knownFailureNames`, `failedNames`, `fileErrors` and, when the run failed before counting, `reason`.

## Waivers

A PR that has to delete or rename away a regression test says so in its body, one line per fix tag. A skip is never waived, because the suite fails on any skipped test; delete the test with a waiver instead:

```text
Regression-waiver: #563 the approval card moved to the bot server; covered by its suite now
```

The line needs a reason. A commit tag matches by prefix, so `Regression-waiver: a1b2c3d …` covers tests tagged `a1b2c3d4e5`.

## What the lint rule checks

`t3code/regression-test-conventions` (`oxlint-plugin-t3code/rules/regression-test-conventions.ts`) runs on `**/*.regression.test.{ts,tsx}` with `vp run check <paths>` and in CI. It reports:

- every banned registration above;
- a title that does not start with `#<number>` or a 7 to 40 character commit SHA;
- a missing `// Regression for <tag>: <url>` comment above the test or its `describe`, or one that names a different tag;
- a title with "known failure" that does not use `it.fails`, an `it.fails` without "known failure" in its title, and an `it.fails` without its `// Known failure: … originally fixed by <tag> <url>` comment;
- an empty body and a body without `expect` or `assert`.

`t3code/no-low-value-comments` bans PR numbers in comments everywhere else. In regression files it lets exactly the two lines above keep theirs (`Regression for <tag>: <url>` and `Known failure: … originally fixed by <tag> <url>`) and still reports any other PR number, so regression files need no disable for it.

The rule has no waiver of its own. To get past it, a PR adds `// oxlint-disable-next-line t3code/regression-test-conventions -- #563 <reason>` and waives `#563` in its body; the deletion guard fails on a new suppression without a waiver.

## What the deletion guard checks

`scripts/nuko/regression-guard.ts --base <ref> [--pr-body-file <file> | --body-from-env | --pr <number or URL>]` compares the regression files at the merge base with `<ref>` against the working tree (tracked and untracked files). It takes the PR body from `--pr-body-file`, else `NUKO_PR_BODY`, else `gh pr view` for the current branch. `vp run check:changed` passes `--body-from-env`, so it reads only `NUKO_PR_BODY`, which is part of its cache key: to use a waiver locally, run it with `NUKO_PR_BODY="$(gh pr view --json body -q .body)"`.

Tests are matched by tag across all regression files, so moving or renaming a file, or rewording a title under the same tag, passes. It fails when:

- a tag has fewer tests than at the merge base (a test deleted, a file deleted, or a title renamed away from its tag), unless the PR body waives the tag;
- a new suppression of `t3code/regression-test-conventions` appears, unless the PR body waives the tag the suppression names;
- a test becomes skipped or disabled (`.skip`, `.todo`, `skipIf`, `runIf`, `xit`, `xtest`). No waiver allows this, because the suite fails on any skipped test; delete the test with a waiver instead.

Each waivable violation prints the waiver line that would allow it. `vp run check:changed` runs the guard whenever a regression file changed, which covers the pre-push check and the nightly catch-up.

## CI

`.github/workflows/nuko-ci.yml` runs in three tiers. Upstream's `ci.yml` changes only by a repository guard on each job (one `# nuko:` line or `if:` per job), so the nightly upstream merge rarely conflicts there.

| Tier | When                                                                                                                                                             | Jobs                                                                                                                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR   | every non-draft PR push; `ready_for_review` starts a draft's run                                                                                                 | `lint`: the deletion guard, then `vp run check:changed origin/<base>` (format, knip, lint and type check of the affected packages and their dependents, and the tests beside the changed files). `nuko/regression-suite`. |
| main | every push to `main`                                                                                                                                             | `nuko/regression-suite`, with the deletion guard against the commit before the push and the waiver from the merged PR                                                                                                     |
| full | 9:50 AM, 4:00 PM and 9:30 PM ET, about 90 minutes before the build machine's batched releases at about 11:20 AM, 5:30 PM and 11:00 PM ET; or `workflow_dispatch` | `t3 test` (`vp run --filter t3 test`) and `t3 build` (`vp run --filter t3 build`), then the commit status `nuko/full-suite`                                                                                               |

- `check:changed` picks the affected packages with `.github/scripts/ci-changes.cjs`, the same mapping upstream's CI uses, and runs only the test files beside the changed files. The full `t3` suite stays in the full tier.
- A new push to a PR cancels that PR's older run. A new push to `main` cancels the older `main` run as well: the main tier checks the tip, and the next run covers every commit the canceled one had, which keeps a burst of merges to one run. The full tier has its own concurrency group with no cancel, so no push stops it midway.
- A catch-up merge is one push, however many upstream commits it carries, so it starts one run. Upstream commits reach Nuko only through that merge, and upstream's workflows are disabled (step 3 below), so nothing runs per upstream commit.
- A scheduled full run skips a commit that already has a passing `nuko/full-suite`. The 5 AM ET release follows the nightly catch-up, which runs the full tier itself on the owner's laptop, so it has no schedule here. The schedule is set in `America/New_York`, so the times hold all year. Releases do not read `nuko/full-suite` yet.

### Runners

In `nuko-nova-dynamics/nuko`, CI runs only on self-hosted runners on machines the owner runs: `build-box` and `spare-box`. No instabox, no GitHub-hosted minutes. In any other repository (the public copy `nuko-nova-dynamics/nukocodebot` and every fork), each job's `runs-on` expression picks GitHub-hosted `ubuntu-latest` instead, so a fork's workflow can never reach a self-hosted runner. Upstream's workflows that ask for Blacksmith runners carry a repository guard and are skipped there.

- Each machine has one runner registration, labeled `nuko-ci`, so each runs one Nuko CI job at a time. Every job asks for `[self-hosted, nuko-ci]` and takes whichever runner is free. When both are busy, jobs wait in the queue.
- GitHub cannot prefer one runner over another: it hands a queued job to any idle runner whose labels match, with no priority or weight. The closest is what this does, one shared label and one slot per machine, so `build-box` and `spare-box` split the work. Pointing jobs at `build-box` alone would make it first choice, but then `spare-box` never helps.
- Both are isolated runners (user `gh-runner`, rootless Docker, `ACTIONS_RUNNER_REQUIRE_JOB_CONTAINER=true`, `_work` wiped after every job except `_work/.pnpm-store`). That is why every job runs in `node:24-bookworm` (pinned by digest) and installs `jq`, `libsecret-1-dev` and `pkg-config` first. A job never sees `~/.nuko/userdata` or anyone's credentials.
- `spare-box` has 16 GB and a 12 GB memory cap on CI (`MemoryMax=12G` on the runner user's slice). If `t3 test` runs out of memory there, give the full-tier jobs a `build-box`-only label.
- `build-box` already runs six runner slots for the other org repos, so a Nuko job can share the host with up to six others.

## Switch on CI

Steps for the owner. Nothing below has been run. Run them in this order so no workflow starts before its runners exist.

### 1. Register one runner on each build machine

Both hosts are already prepared as runner hosts by the owner's machine-setup repository (`scripts/setup-runner-host.sh`). From the laptop, in that repository, add one repo-level slot per host with its script. It mints a one-hour registration token, checks the runner's SHA-256, writes the slot's `.env` (container jobs only, the cleanup hook) and enables the `gh-runner@<slot>` user service, so the runner starts on boot. A repo-level slot takes only Nuko's jobs, and a runner process runs one job at a time.

```sh
cd <machine-setup checkout>
scripts/add-runner-slot.sh build-box nuko-ci build-box-nuko-ci nuko-ci --repo nuko-nova-dynamics/nuko
scripts/add-runner-slot.sh spare-box nuko-ci spare-box-nuko-ci nuko-ci --repo nuko-nova-dynamics/nuko
gh api repos/nuko-nova-dynamics/nuko/actions/runners \
  --jq '.runners[] | [.name, .status, ([.labels[].name] | join(","))] | @tsv'
```

Expect two rows, `build-box-nuko-ci` and `spare-box-nuko-ci`, `online`, with `self-hosted,Linux,X64,nuko-ci`. Do not add more slots: one per machine is the one-job-per-runner limit. To take a machine out, stop its slot (`sudo -u gh-runner -H env XDG_RUNTIME_DIR=/run/user/$(id -u gh-runner) systemctl --user disable --now gh-runner@nuko-ci`) and delete the registration with `gh api -X DELETE repos/nuko-nova-dynamics/nuko/actions/runners/<id>`.

### 2. Disable upstream's workflows

Every workflow in `.github/workflows/` except `nuko-ci.yml` comes from upstream T3 Code. Once Actions is on, these would start: on `pull_request` or `push` (`Agent Context Budget`, `CI`, `Deploy T3 Connect relay`, `Desktop macOS Preview`, `Issue Labels`, `Issue Vouch`, `Mobile Dev Client`, `Mobile EAS Preview`, `Mobile EAS Production`, `Mobile Fingerprint Check`, `Mobile Nitro CD`, `PR Vouch`, `Deploy relay preview`, `Web Preview`, and `Release` on tag pushes), on `pull_request_target` (`Desktop macOS Preview Publish`, `Mobile EAS Preview (Fork)`, `PR Limits`, `PR Size`, `Clean up relay preview`), on `workflow_run` (`Mobile Fingerprint Label`, `Thread Transfer Report`), and on `schedule` (`Mobile Android APK`, `Release`, `Close stale "needs more info" issues`). Several ask for GitHub-hosted `ubuntu-24.04`/`ubuntu-latest`; the rest ask for Blacksmith runners this repository does not have and would sit queued. Disable all of them, the reusable ones included:

```sh
R=nuko-nova-dynamics/nuko
gh workflow disable "Agent Context Budget" -R $R
gh workflow disable "CI" -R $R
gh workflow disable "Deploy T3 Connect relay" -R $R
gh workflow disable "Desktop macOS Preview Publish" -R $R
gh workflow disable "Desktop macOS Preview" -R $R
gh workflow disable "Issue Labels" -R $R
gh workflow disable "Issue Vouch" -R $R
gh workflow disable "Mobile Android APK" -R $R
gh workflow disable "Mobile Dev Client" -R $R
gh workflow disable "Mobile EAS Preview Build" -R $R
gh workflow disable "Mobile EAS Preview (Fork)" -R $R
gh workflow disable "Mobile EAS Preview" -R $R
gh workflow disable "Mobile EAS Production Build" -R $R
gh workflow disable "Mobile EAS Production" -R $R
gh workflow disable "Mobile Fingerprint Check" -R $R
gh workflow disable "Mobile Fingerprint Label" -R $R
gh workflow disable "Mobile Nitro CD" -R $R
gh workflow disable "Mobile Showcase Screenshots" -R $R
gh workflow disable "PR Limits" -R $R
gh workflow disable "PR Size" -R $R
gh workflow disable "PR Vouch" -R $R
gh workflow disable "Publish AUR package" -R $R
gh workflow disable "Clean up relay preview" -R $R
gh workflow disable "Deploy relay preview" -R $R
gh workflow disable "Release desktop build" -R $R
gh workflow disable "Release" -R $R
gh workflow disable 'Close stale "needs more info" issues' -R $R
gh workflow disable "Thread Transfer Report" -R $R
gh workflow disable "Web Preview" -R $R
gh workflow disable "Windows Tests" -R $R
gh workflow list --all -R $R    # every row but "Nuko CI" should read disabled_manually
```

If GitHub refuses these while Actions is off, run step 3 first and these lines right after it, before anything is pushed. A catch-up that brings in a new upstream workflow file adds it enabled; rerun `gh workflow list --all -R $R` after catch-ups until the catch-up disables new upstream workflows itself.

### 3. Turn on Actions

Only GitHub's own actions and Vite+'s setup action (used by `.github/actions/setup-ci-deps`), and a read-only default token:

```sh
R=nuko-nova-dynamics/nuko
gh api -X PUT repos/$R/actions/permissions --input - <<'EOF'
{ "enabled": true, "allowed_actions": "selected" }
EOF
gh api -X PUT repos/$R/actions/permissions/selected-actions --input - <<'EOF'
{ "github_owned_allowed": true, "verified_allowed": false, "patterns_allowed": ["voidzero-dev/setup-vp@*"] }
EOF
gh api -X PUT repos/$R/actions/permissions/workflow --input - <<'EOF'
{ "default_workflow_permissions": "read", "can_approve_pull_request_reviews": false }
EOF
```

### 4. Require the PR checks

`main` already restricts pushes to the owner's accounts; this keeps that and adds the two PR-tier checks. `t3 test` and `t3 build` run in the full tier, not on PRs, so requiring them would block every PR; they gate releases through `nuko/full-suite` instead. `enforce_admins` stays off so the catch-up's direct push to `main` still goes through.

```sh
gh api -X PUT repos/nuko-nova-dynamics/nuko/branches/main/protection --input - <<'EOF'
{
  "required_status_checks": {
    "strict": false,
    "checks": [{ "context": "nuko/regression-suite" }, { "context": "lint" }]
  },
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": { "users": ["<owner-login>", "<second-login>"], "teams": [], "apps": [] },
  "allow_force_pushes": false,
  "allow_deletions": false
}
EOF
```

### 5. First runs

```sh
gh workflow run "Nuko CI" -R nuko-nova-dynamics/nuko -f ref=main   # the full tier, once
gh run list --workflow "Nuko CI" -R nuko-nova-dynamics/nuko --limit 5
```

Open a small PR to see the PR tier. Each job's log names the runner that took it.
