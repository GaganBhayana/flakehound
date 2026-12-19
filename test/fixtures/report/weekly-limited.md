# FlakeHound weekly report for `acme/app`

2026-12-01 to 2026-12-07

- Flaky tests: 5
- Broken tests: 1
- Jobs failed by flaky tests: 10
- CI time wasted on those jobs: 48 min (4 jobs without a known duration not counted)

## Flaky tests by impact

| # | Test | Why | Failed runs | Impact | Wasted |
| ---: | --- | --- | --- | ---: | ---: |
| 1 | `retries the connection pool` in `tests/db.test.ts` | same commit | 4 of 18 | 13 min | 32 min |

…and 2 more.

Impact is the lower bound of the failure rate × runs × the median job time; wasted time is the time of the jobs these tests failed.

## Flaky tests without job timings

- `untimed one`: often switches between passing and failing; failed 4 of 20 runs
- …and 1 more.

## Failure modes

- `retries the connection pool` in `tests/db.test.ts`: 1 failure mode
  - 4× `Timeout of <n>ms exceeded at <time>` at `src/db/pool.ts in Pool.acquire`, last seen 2026-12-02

## Broken tests

- `runs migrations` in `tests/migrate.test.ts`: failed 8 of 18 runs, last run 2026-12-02
