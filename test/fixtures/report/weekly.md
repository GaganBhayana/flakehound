# FlakeHound weekly report for `acme/app`

2026-12-01 to 2026-12-07

- Flaky tests: 3
- Broken tests: 1
- Jobs failed by flaky tests: 6
- CI time wasted on those jobs: 48 min

## Flaky tests by impact

| # | Test | Why | Failed runs | Impact | Wasted |
| ---: | --- | --- | --- | ---: | ---: |
| 1 | `retries the connection pool` in `tests/db.test.ts` | same commit | 4 of 18 | 13 min | 32 min |
| 2 | `expires cache entries` in `tests/cache.test.ts` | same commit | 1 of 18 | 1.4 min | 8 min |
| 3 | ``renders `<img src=x onerror=alert(1)>` \| @octocat fixes #1 [click](https://evil.example) ## **owned**`` | same commit | 1 of 18 | 1.4 min | 8 min |

Impact is the lower bound of the failure rate × runs × the median job time; wasted time is the time of the jobs these tests failed.

## Failure modes

- `retries the connection pool` in `tests/db.test.ts`: 1 failure mode
  - 4× `Timeout of <n>ms exceeded at <time>` at `src/db/pool.ts in Pool.acquire`, last seen 2026-12-02
- `expires cache entries` in `tests/cache.test.ts`: 1 failure mode
  - 1× `expected <n> to equal <n>`, last seen 2026-12-01
- ``renders `<img src=x onerror=alert(1)>` | @octocat fixes #1 [click](https://evil.example) ## **owned**``: 1 failure mode
  - 1× ````got ``` </details> evil @everyone second line````, last seen 2026-12-01

## Broken tests

- `runs migrations` in `tests/migrate.test.ts`: failed 8 of 18 runs, last run 2026-12-02
