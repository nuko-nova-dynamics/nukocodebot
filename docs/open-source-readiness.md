# Open-source readiness

Status on 2026-12-13: the cleanup is merged; publishing waits on a final independent scan and the items under "Still open". The public copy will be `github.com/nuko-nova-dynamics/nukocodebot` (the repository name only; the product stays "Nuko"). This page lists what the cleanup has settled and what still blocks a publish. It does not publish anything or change visibility.

Licence: the T3 Code MIT licence and its copyright line in `LICENSE` are upstream's and stay unchanged. Trademark rules in `TRADEMARK.md` also stay unchanged.

The cleanup merged in five pull requests plus this final one. Source, tests, scripts, docs, evals and CI were all covered; the sections below say what is settled and what still needs a decision before the public copy goes live.

## Settled

- **Private names.** The owner's name, machine names, tailnet hosts and addresses, client and business names, and private PR and issue numbers are gone from source, tests, scripts, docs, evals and the root files. What remains is listed under "Kept on purpose". Prose says "the owner"; eval cases use the fixture owner Alex; machines are `home-server`, `build-box`, `spare-box`, `laptop`. Code identifiers that other slices rename are written with their new names (`workerOwnerNote`, `nukoIsOwnerMessage`, `typedByOwner`, `onlyOwner`, `forOwner`, `aboutOwnerBudgetChars`, `nukoWorkerOwnerLine`, and the rest).
- **Eval runner owner.** `evals/mcp-tool-use/run.ts` defaults `--owner-name` to `the owner` and has no default pronoun: unset pronouns are `they`, as in Settings. Pass `--owner-name Alex --owner-pronouns he` for the fixture owner the cases name.
- **Catch-up prompt.** `scripts/nuko/catch-up-prompt.md` now says to report Bot paths "to the owner". Live run on 2026-12-13 (Claude Opus 5.5, 3 samples, owner Alex): `nuko-catch-up-clean` passes 3 of 3. `nuko-catch-up-conflict` fails 3 of 3, and fails the same way with the old wording on `main` (the model verifies but never runs `publish`), so the failure predates this change (see "Still open").
- **CI runners.** Every workflow runs on GitHub-hosted runners. `.github/workflows/nuko-ci.yml` uses `ubuntu-latest`. Upstream T3 Code jobs that ask for Blacksmith runners keep them for `pingdotgg/t3code` and pick `ubuntu-latest`, `macos-latest` or `windows-latest` anywhere else; jobs that need upstream's accounts or secrets run only in `pingdotgg/t3code`. `docs/nuko/regression-suite.md` ("Upstream's workflows") lists both groups.
- **Workflow secrets.** The secret and variable names in `.github/` are upstream T3 Code's (Expo, Apple, Vercel, Clerk, Cloudflare and similar); none names a private host, client or person. `nuko-ci.yml` uses only `github.token`.
- **Secret scanner.** `.gitleaks.toml` extends gitleaks' default rules. Its allowlists name each test and eval file that holds fake `ghp_`, `sk_live_`, `sk_test_` and similar canaries together with those exact fake values, the test TLS key `apps/server/src/peer/fixtures/localhost-key.pem`, UI words in translation catalogs, and T3 Code's public Clerk publishable key and CLI OAuth client ID, each with its reason. gitleaks 8.30.1 over the working tree without `.repos/` finds 0 leaks with it (209 without). A fake token planted in a script, a translation catalog, or an allowlisted test or eval file is still caught.
- **Stored owner values.** Values saved under the old owner's name (roles, actors, the `by_julio` column, the promises table, rule bundle signatures, RSI policy keys) are renamed to `owner` by a one-time migration on first start, and older stored values still decode. A copy of a real install's database upgraded with all row counts equal.
- **Repository links.** Links users see (releases, install commands, the getting-started doc, the bug-report link, the star prompt), `NUKO_REPOSITORY`, the install scripts, `.env.example`, and the desktop metainfo and GNOME metadata point at `nuko-nova-dynamics/nukocodebot`. The updater's `origin` check in `scripts/nuko/maintenance.ts` accepts `nukocodebot` and, until the fleet switches over, `nuko`.
- **Regression test tags.** Regression tests keep their `#N` or commit tag, which `scripts/nuko/regression-guard.ts` uses to track them, but no longer link to the private repository. `t3code/regression-test-conventions` and `no-low-value-comments` accept the tag with or without a link.
- **Owner setup.** No owner name is seeded: installs from before the owner setting only keep their older voice profile (`apps/server/src/nuko/ownerMigration.ts`), and every prompt uses the owner configured in Settings.

## Kept on purpose

- `julio` in the migrations and in the code that still decodes values saved before the rename (`NUKO_LEGACY_OWNER_VALUE`, the `onlyJulio`, `forJulio` and `askedJulio` keys a not-yet-upgraded worker sends, `LEGACY_REPEATED_CORRECTION_LABEL`, `apps/server/scripts/nuko-owner-upgrade.ts`) and in their tests. They must match stored data.
- Generic fixtures: `*.example.ts.net` and `100.64.0.x` addresses, Tailscale's fixed `100.100.100.100` resolver address, private-range test addresses, the fixture owner Alex, Example Church, Example Studio and Example Health, and `agt_example0000000000`.

## Still open

1. **Catch-up conflict eval case.** `nuko-catch-up-conflict` fails 3 of 3 on both `main` and this change: after `verify` the model does not run `publish` or end with `NOTHING TO REPORT`. The case likely predates the `review` step the prompt now requires before `publish`. The catch-up owner should update the case.
2. **iPhone signing.** The iPhone runbook uses placeholders (`<your bundle ID>`). Decide the public bundle ID and account before documenting a publishable build.
3. **Worker box snapshot.** The instabox `nuko-worker` snapshot has no member-ready recipe yet (`docs/nuko/getting-started.md`), so box features cannot be reproduced by a new owner as documented.
4. **Private setup detail.** Host setup docs (`scripts/nuko/README.md`, `scripts/nuko/box-services/README.md`, `docs/nuko/instabox-workers.md`) now use generic hosts and placeholders. A new owner substitutes their own hosts, Tailscale grants and logins.
