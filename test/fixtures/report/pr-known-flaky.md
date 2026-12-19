### FlakeHound: known flaky tests, safe to rerun

All 2 failed tests are known to be flaky, so this failure is probably not caused by this change. Re-running the failed jobs should pass.

**Known flaky (2)**

- `expires cache entries` in `tests/cache.test.ts`: passed and failed on the same commit; failed 1 of 18 runs. This run: `expected <n> to equal <n>`
- `retries the connection pool` in `tests/db.test.ts`: passed and failed on the same commit; failed 4 of 18 runs. This run: `Timeout of <n>ms exceeded at <time>`
