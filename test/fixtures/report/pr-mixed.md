### FlakeHound: 2 failed tests are not known to be flaky

2 failed tests are known to be flaky, but the others may come from this change.

**Not known to be flaky (2)**

- `runs migrations` in `tests/migrate.test.ts` (already failing before this run): `relation "users" does not exist`
- `adds numbers`: no failure message

**Known flaky (2)**

- ``renders `<img src=x onerror=alert(1)>` | @octocat fixes #1 [click](https://evil.example) ## **owned**``: passed and failed on the same commit; failed 1 of 18 runs. This run: ````got ``` </details> evil @everyone second line````
- `retries the connection pool` in `tests/db.test.ts`: passed and failed on the same commit; failed 4 of 18 runs. This run: `Timeout of <n>ms exceeded at <time>`
