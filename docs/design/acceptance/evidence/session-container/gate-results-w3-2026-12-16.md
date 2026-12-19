# W3-Integrator final gate results — 2026-12-16 (Asia/Shanghai)

Order: npm run typecheck -> npm run build -> npm test -> git diff --check

1) npm run typecheck — exit code 0
> evolution-computer-use-win@0.5.0 typecheck
> tsc --noEmit

2) npm run build — exit code 0
> evolution-computer-use-win@0.5.0 build
> node -e "require('fs').rmSync('lib',{recursive:true,force:true})" && tsc -p tsconfig.build.json

3) npm test — exit code 0 (full log: npm-test-full-w3-2026-12-16.log — 日志证据已清理)
ℹ tests 670
ℹ suites 0
ℹ pass 668
ℹ fail 0
ℹ cancelled 0
ℹ skipped 2
ℹ todo 0
ℹ duration_ms 40059.5683

4) git diff --check — exit code 0 (no output)

Baseline before Wave 3 (after W2): 612 tests / 610 pass / 0 fail / 2 skipped.
Final: 670 tests / 668 pass / 0 fail / 2 skipped (+58 tests, +58 pass).

First full npm test attempt (22:03) — exit code 1: 669 tests / 665 pass / 2 fail / 2 skipped / 39056.7479 ms.
- tests/nativeLoader.test.ts:228 asserted the old production whitelist phrase; the production whitelist is
  intentionally widened in W3, so the test was synchronised. nativeLoader suite after the fix: 17 tests / 17 pass.
- tests/desktopUia.test.ts:18 failed under concurrent suite load (fixture exited 1, 15228 ms). Single-file rerun:
  exit 0, 1 test / 1 pass / 0 fail / 10846.35 ms. No source change was made for it.
The all-green rerun above followed both checks.

Specialty rerun (16 files; log w3-specialty-tests-2026-12-16.log — 日志证据已清理): exit 0, tests 264 / pass 264 / fail 0 /
skipped 0 / duration_ms 36531.242.

Additional checks: node --check plugin/lib/client.js exit 0; PowerShell AST errors=0 and non-ASCII bytes=0
for the 7 W3-changed/new .ps1 files (w3-ps1-ast-check-2026-12-16.txt; repo-wide 9 pre-existing non-ASCII
.ps1 files are untouched legacy).
