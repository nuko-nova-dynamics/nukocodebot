# Regression suite

Nuko keeps a test for every bug it has fixed and does not want back. These tests run on every pull request, on every push to `main` (including the nightly upstream catch-up merge), and before each batched release. A lint rule and a deletion guard keep them from being skipped, emptied or deleted quietly.

## What counts as a regression test

A file named `*.regression.test.ts` (or `.tsx`). Server ones live in `apps/server/src/nuko/regression/<area>/`. Other packages keep the suffix next to their code. The runner finds every tracked file with that suffix, so a file is in the suite as soon as it is committed.

## Conventions

- Every `it`/`test` title starts with the fix PR number or a fix commit's short SHA: `it("#563 keeps the approval card after a restart", ...)`.
- Directly above each test, or above its `describe`, one comment line links the fix:

  ```ts
  // Regression for #563
  it("#563 keeps the approval card after a restart", () => { ... });
  ```

- A test for a bug that is back on `main` is a known failure. It uses `it.fails`, says "known failure" in its title, and has this comment instead:

  ```ts
  // Known failure: regressed on main; originally fixed by #580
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
- a missing `// Regression for <tag>` comment above the test or its `describe`, one that names a different tag, or one followed by anything but `: <url>` (the link is optional);
- a title with "known failure" that does not use `it.fails`, an `it.fails` without "known failure" in its title, and an `it.fails` without its `// Known failure: … originally fixed by <tag>` comment (a trailing `<url>` is optional);
- an empty body and a body without `expect` or `assert`.

`t3code/no-low-value-comments` bans PR numbers in comments everywhere else. In regression files it lets exactly the two lines above keep theirs (`Regression for <tag>` and `Known failure: … originally fixed by <tag>`, each with an optional link) and still reports any other PR number, so regression files need no disable for it.

The rule has no waiver of its own. To get past it, a PR adds `// oxlint-disable-next-line t3code/regression-test-conventions -- #563 <reason>` and waives `#563` in its body; the deletion guard fails on a new suppression without a waiver.

## What the deletion guard checks

`scripts/nuko/regression-guard.ts --base <ref> [--pr-body-file <file> | --body-from-env | --pr <number or URL>]` compares the regression files at the merge base with `<ref>` against the working tree (tracked and untracked files). It takes the PR body from `--pr-body-file`, else `NUKO_PR_BODY`, else `gh pr view` for the current branch. `vp run check:changed` passes `--body-from-env`, so it reads only `NUKO_PR_BODY`, which is part of its cache key: to use a waiver locally, run it with `NUKO_PR_BODY="$(gh pr view --json body -q .body)"`.

Tests are matched by tag across all regression files, so moving or renaming a file, or rewording a title under the same tag, passes. It fails when:

- a tag has fewer tests than at the merge base (a test deleted, a file deleted, or a title renamed away from its tag), unless the PR body waives the tag;
- a new suppression of `t3code/regression-test-conventions` appears, unless the PR body waives the tag the suppression names;
- a test becomes skipped or disabled (`.skip`, `.todo`, `skipIf`, `runIf`, `xit`, `xtest`). No waiver allows this, because the suite fails on any skipped test; delete the test with a waiver instead.

Each waivable violation prints the waiver line that would allow it. `vp run check:changed` runs the guard whenever a regression file changed, which covers the pre-push check and the nightly catch-up.

## CI

`.github/workflows/nuko-ci.yml` runs in three tiers. Upstream's `ci.yml` changes only by the runner each job asks for outside `pingdotgg/t3code` (one `# nuko:` line per job), so the nightly upstream merge rarely conflicts there.

| Tier | When                                                                                                                                                             | Jobs                                                                                                                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR   | every non-draft PR push; `ready_for_review` starts a draft's run                                                                                                 | `lint`: the deletion guard, then `vp run check:changed origin/<base>` (format, knip, lint and type check of the affected packages and their dependents, and the tests beside the changed files). `nuko/regression-suite`. |
| main | every push to `main`                                                                                                                                             | `nuko/regression-suite`, with the deletion guard against the commit before the push and the waiver from the merged PR                                                                                                     |
| full | 9:50 AM, 4:00 PM and 9:30 PM ET, about 90 minutes before the build machine's batched releases at about 11:20 AM, 5:30 PM and 11:00 PM ET; or `workflow_dispatch` | `t3 test` (`vp run --filter t3 test`) and `t3 build` (`vp run --filter t3 build`), then the commit status `nuko/full-suite`                                                                                               |

- `check:changed` picks the affected packages with `.github/scripts/ci-changes.cjs`, the same mapping upstream's CI uses, and runs only the test files beside the changed files. The full `t3` suite stays in the full tier.
- A new push to a PR cancels that PR's older run. A new push to `main` cancels the older `main` run as well: the main tier checks the tip, and the next run covers every commit the canceled one had, which keeps a burst of merges to one run. The full tier has its own concurrency group with no cancel, so no push stops it midway.
- A catch-up merge is one push, however many upstream commits it carries, so it starts one run. Upstream commits reach Nuko only through that merge, so nothing runs per upstream commit.
- A scheduled full run skips a commit that already has a passing `nuko/full-suite`. The 5 AM ET release follows the nightly catch-up, which runs the full tier itself on the owner's laptop, so it has no schedule here. The schedule is set in `America/New_York`, so the times hold all year. Releases do not read `nuko/full-suite` yet.

### Runners

Every job runs on GitHub's hosted runners, which cost nothing for a public repository: `ubuntu-latest` for Nuko CI, and `ubuntu-latest`, `macos-latest` or `windows-latest` for upstream's jobs. Upstream's workflows keep their Blacksmith runner labels for `pingdotgg/t3code` and pick the hosted runner anywhere else, one `runs-on` expression per job. No workflow asks for a self-hosted runner, and the organization's runner groups do not serve public repositories.

## Upstream's workflows

Every workflow in `.github/workflows/` except `nuko-ci.yml` comes from upstream T3 Code.

- **Run here:** `CI`, `Mobile Fingerprint Check` and its trusted half `Mobile Fingerprint Label`, `Thread Transfer Report` (comments on PRs after `CI`), `Agent Context Budget`, `Issue Labels`, `Issue Vouch`, `PR Vouch`, `PR Size`, `PR Limits` and `Close stale "needs more info" issues`. `Windows Tests` and `Mobile Showcase Screenshots` run on `workflow_dispatch`. The label, vouch and limit workflows read the repository they run in; collaborators with write access count as trusted, and `.github/VOUCHED.td` and `.github/TRIAGE_EXEMPTIONS.td` stay upstream's lists. `PR Limits` only logs what it would do until the repository variable `PR_LIMITS_ENFORCE` is `true`.
- **Upstream only:** they publish to upstream's accounts or need its secrets, so their jobs check for `pingdotgg/t3code` and are skipped here: `Release`, `Release desktop build`, `Publish AUR package`, `Deploy T3 Connect relay`, `Deploy relay preview`, `Clean up relay preview`, `Web Preview`, `Desktop macOS Preview` and its publish half, `Mobile Android APK`, `Mobile Dev Client`, `Mobile Nitro CD`, and the `Mobile EAS` preview and production workflows. Nuko builds and releases from the owner's machines instead.

A catch-up that brings in a new upstream workflow adds it enabled. If it asks for a Blacksmith runner, give it the same `runs-on` expression, or a `pingdotgg/t3code` check when it needs upstream's accounts.

## Repository settings

Required checks on `main` (ruleset "main: owner approves every PR"): `lint` and `nuko/regression-suite`, both from Nuko CI. Upstream's `CI` has a job named `Lint` too; it must pass, but it is not the required one. `t3 test` and `t3 build` run in the full tier, not on PRs; they gate releases through `nuko/full-suite`.

```sh
R=nuko-nova-dynamics/nukocodebot
gh workflow run "Nuko CI" -R $R -f ref=main   # the full tier, once
gh run list --workflow "Nuko CI" -R $R --limit 5
```
