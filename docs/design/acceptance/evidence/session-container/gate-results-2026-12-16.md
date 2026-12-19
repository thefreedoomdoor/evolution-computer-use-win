# W2-Integrator gate results — 2026-12-16 (Asia/Shanghai)

Order: npm run typecheck -> npm run build -> npm test -> git diff --check

1) npm run typecheck — exit code 0
> evolution-computer-use-win@0.5.0 typecheck
> tsc --noEmit

2) npm run build — exit code 0
> evolution-computer-use-win@0.5.0 build
> node -e "require('fs').rmSync('lib',{recursive:true,force:true})" && tsc -p tsconfig.build.json

3) npm test — exit code 0 (full log: npm-test-full-2026-12-16.log — 日志证据已清理)
ℹ tests 612
ℹ suites 0
ℹ pass 610
ℹ fail 0
ℹ cancelled 0
ℹ skipped 2
ℹ todo 0
ℹ duration_ms 53285.4424

4) git diff --check — exit code 0 (no output)

Baseline after W2 workers: 602 tests / 600 pass / 0 fail / 2 skipped. Final: 612 tests / 610 pass / 0 fail / 2 skipped (+10 new tests, +10 pass).

Note: the first full npm test attempt exited 1 because tests/computerCdp.test.ts:33
("a request the browser never answers times out, and a closed socket fails what is pending")
timed out under concurrent suite load (1 fail). The file alone reran exit 0 (2/2 pass), and the
second full npm test run above is all-green. No source change was made for it.
