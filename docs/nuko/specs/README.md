# TLA+ models

Models of Nuko's steps that can happen in more than one order. TLC, the TLA+ model checker, explores every order and reports the first one that breaks a rule, with the steps that got there.

```sh
vp run nuko:specs              # every config
vp run nuko:specs BoxLaunch    # the configs whose names start with BoxLaunch
```

TLC needs Java 11 or later (`JAVA_HOME`, or `java` on PATH). `scripts/nuko/specs.ts` downloads TLC 1.7.4 once, checks its SHA-256 and keeps it in `~/.cache/nuko/tla`; `TLA2TOOLS_JAR` names a copy already on the machine. TLC is heavy: run it on a fleet Linux host or an instabox box, not on a Mac in use.

| Model           | What it covers                                                                                                                                                                                                                                                                                                                                                                                                   | Came from                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `BoxLaunch.tla` | A project launch on an instabox box (`apps/server/src/nuko/boxes/controller.ts`): create under the org's box limit, wait until git on the box can sign in with its credential, clone with bounded retries, register the project, start the thread; on failure mark the row failed and delete the box, with a failed delete retried by the sweep; a server restart and the start sweep. Several launches at once. | Box launches failing at the clone on Dec 10 and Dec 11, 2026 |

## Configs

The first line of each `<Model><Variant>.cfg` says what TLC must find:

- `\* expect: ok`: no rule breaks. This is the code as it is.
- `\* expect: violation <Invariant>` or `\* expect: violation temporal`: TLC must find that rule broken. Such a config keeps a known bug in the model, which shows the model can catch it.

| Config                   | Expects                                | Why                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BoxLaunch`              | ok                                     | Three launches at once under a limit of two boxes, one whose credential never works, every order of box creation and credential readiness, up to two dropped clones each, one restart. No clone starts before git can sign in, no success without a clone, every failure keeps git's exit code and stderr, every launch ends, and a failed launch's box is deleted even when the first delete fails. |
| `BoxLaunchFailures`      | ok                                     | A branch missing from origin and a failing project registration: each fails once with its error, and its box is deleted.                                                                                                                                                                                                                                                                             |
| `BoxLaunchNonLoginShell` | `GoodLaunchSucceeds` broken (temporal) | Before the Dec 11 launch fix: commands ran in the non-login shell of `instabox ssh`, which has no `GH_TOKEN`.                                                                                                                                                                                                                                                                                        |
| `BoxLaunchNoRetry`       | `GoodLaunchSucceeds` broken (temporal) | After the Dec 11 launch fix: one clone try, so one dropped connection fails a launch that had nothing wrong with it.                                                                                                                                                                                                                                                                                 |
| `BoxLaunchNoWait`        | `NeverCloneBeforeCredential` broken    | A clone that does not wait for the credential can start before the box can sign in.                                                                                                                                                                                                                                                                                                                  |
| `BoxLaunchNoStderr`      | `FailureExplained` broken              | Before this fix, the error said only "git clone of <url> failed on the box".                                                                                                                                                                                                                                                                                                                         |
| `BoxLaunchDeleteOnce`    | `NoBoxLeftOnFailure` broken            | A cleanup whose failed `instabox rm` closes the row: nothing tries the delete again, and the box stays.                                                                                                                                                                                                                                                                                              |

## When to add one

When a change involves two things that can happen in either order: a box and its Secrets, a server and a restart, two launches and one limit. Model only what decides the order. Add the bug as its own config that expects the violation, then the fixed config that expects `ok`.
