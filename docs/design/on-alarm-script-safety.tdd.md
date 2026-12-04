# TDD evidence: page scripts in scheduled routines

Date: 2026-12-02

## User journey

A scheduled `onAlarm` procedure must not execute page JavaScript implicitly. A user-triggered procedure may still use a `script` step.

## Test evidence

| Guarantee | Test | Result |
| --- | --- | --- |
| An `onAlarm` procedure containing a page script is rejected even when the script has no `outward` marker. | `tests/computerFormat.test.ts` — `an automatic routine cannot execute a page script without an outward marker` | RED before implementation: failed with “Missing expected exception”; GREEN after implementation. |
| Legacy on-disk scheduled procedures containing a page script are excluded before the routine runner opens a browser tab. | `tests/routines.test.ts` — `legacy scheduled procedures containing page scripts are ignored and never executed` | PASS |
| Manually run procedures retain support for page scripts. | `tests/computerFormat.test.ts` — `a user-triggered procedure may still use a page script` | PASS |
| Existing routine summaries and normal procedure execution remain valid. | `tests/computerRun.test.ts`, `tests/routines.test.ts` | PASS |

Commands and results:

- RED: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test --test-name-pattern="automatic routine cannot execute a page script" tests/computerFormat.test.ts` — 1 failing test, expected exception missing.
- GREEN: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/computerFormat.test.ts tests/computerRun.test.ts tests/routines.test.ts` — 35/35 passed.
- Full suite: `npm test` — 894 tests, 892 passed, 0 failed, 2 skipped.
- Type check: `npm run typecheck` — passed.
- Diff formatting: `git diff --check` — passed.

Coverage was not measured; the repository has no configured coverage command. The two environment-gated real Edge and desktop acceptance tests remain skipped in this run.
