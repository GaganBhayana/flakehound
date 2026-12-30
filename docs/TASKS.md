# FlakeHound tasks

Status values: `todo`, `review (PR #n)`, `done (PR #n)`, `blocked: <reason>`. Sizes: S (under 150 lines changed), M (150–400). One task per PR. M0 tasks are pure logic with no I/O.

## M0 Foundation

### FH-001 Minimal, safe XML parser
- Status: done (PR #1)
- Size: M
- Depends on: none
- Goal: `src/xml/parse.ts`: a small non-validating XML parser for test reports: elements, attributes, text, CDATA, comments, the five predefined entities and numeric character references. Rejects DOCTYPE and external entities (no XXE), caps depth (default 64) and input size.
- Acceptance: tests for each construct, malformed input errors with line numbers, DOCTYPE rejection, depth limit.

### FH-002 JUnit XML to normalised results
- Status: done (PR #2)
- Size: M
- Depends on: FH-001
- Goal: `src/junit/normalise.ts` maps `<testsuites>/<testsuite>/<testcase>` with `<failure>`, `<error>`, `<skipped>`, `system-out` into `TestResult {id, suite, name, file?, status: passed|failed|error|skipped, durationMs, message?, stack?}`. Stable `id` from suite + name + file.
- Acceptance: fixtures in the shapes produced by Jest (jest-junit), Vitest, pytest, gotestsum, Surefire and RSpec (written for tests), each with expected output.

### FH-003 Run metadata model
- Status: done (PR #3)
- Size: S
- Depends on: FH-002
- Goal: `src/model.ts` with `RunMeta {repo, workflow, job, runId, attempt, sha, branch, os, startedAt}` and `Observation {meta, result}`; validators for upload payloads.
- Acceptance: tests for valid and invalid payloads.

### FH-004 Wilson score interval
- Status: done (PR #4)
- Size: S
- Depends on: none
- Goal: `src/stats/wilson.ts` computes the Wilson interval for a failure proportion at a given confidence.
- Acceptance: tests against known values (for example 5 failures in 100 at 95%), edge cases n=0 and p=0 or 1.

### FH-005 Flaky detection
- Status: done (PR #6)
- Size: M
- Depends on: FH-003, FH-004
- Goal: `src/stats/detect.ts` labels each test `stable|flaky|broken|insufficient-data` from observations: same-SHA pass and fail means flaky; otherwise use flip rate and the Wilson lower bound with configurable thresholds and minimum runs.
- Acceptance: table tests covering reruns on one SHA, a consistently failing test (broken, not flaky), and low samples.

### FH-006 Failure signature normaliser
- Status: done (PR #7)
- Size: S
- Depends on: FH-002
- Goal: `src/cluster/signature.ts` normalises messages and top stack frames: replaces numbers, hex ids, UUIDs, temp paths, timestamps and ports with placeholders; keeps the first N in-repo frames.
- Acceptance: tests show two runs of the same failure map to one signature and different failures don't.

### FH-007 Clustering failures
- Status: done (PR #8)
- Size: S
- Depends on: FH-006
- Goal: `src/cluster/group.ts` groups failures per test by signature, with counts, first/last seen and sample ids.
- Acceptance: tests with three failure modes for one test.

### FH-008 Flakiness ranking and wasted-time estimate
- Status: done (PR #9)
- Size: S
- Depends on: FH-005
- Goal: `src/stats/rank.ts` ranks flaky tests by impact (failure rate × runs × job duration) and estimates CI minutes wasted on reruns.
- Acceptance: tests with a small synthetic history.

### FH-009 Quarantine file generators
- Status: done (PR #10)
- Size: M
- Depends on: FH-002
- Goal: `src/quarantine/` produces minimal, reversible quarantine edits: Jest/Vitest (`test.skip` with a `// flakehound: quarantined until YYYY-MM-DD (#issue)` comment), Go (`t.Skip`). Plus an un-quarantine operation. pytest moved to FH-009b.
- Acceptance: tests apply and revert edits on fixture files byte-for-byte.

### FH-009b pytest quarantine edits
- Status: done (PR #11)
- Size: M
- Depends on: FH-009
- Goal: extend `src/quarantine/` with pytest: `@pytest.mark.skip(reason="flakehound: quarantined until YYYY-MM-DD (#issue)")` above `def test_…` (functions, `async def`, methods in `Test…` classes, after other decorators, at the def's indent); plus un-quarantine, and `.py` in `quarantineTest`. A file that does not import `pytest` is refused here; the list for those files is FH-009c.
- Acceptance: tests apply and revert edits on fixture files byte-for-byte, including CRLF, decorators, nested classes, parametrised names (`test_x[1]` maps to the function) and names that appear only in strings or comments.

### FH-009c pytest quarantine list for files without `import pytest`
- Status: done (PR #13)
- Size: S
- Depends on: FH-009b
- Goal: add and remove a line `<path>::<node id>  # flakehound: quarantined until YYYY-MM-DD (#issue)` in a `quarantine.txt` list of pytest node ids, for test files that do not import `pytest` (where FH-009b refuses), with a short `conftest.py` snippet in the docs that skips the listed ids; `quarantineTest` callers get a clear code telling them to use the list.
- Acceptance: tests add and remove entries byte-for-byte (CRLF, missing final newline, duplicates refused, entries written by hand left alone) and refuse node ids with line breaks or `#`.

### FH-010 Report renderer
- Status: done (PR #12)
- Size: S
- Depends on: FH-007, FH-008
- Goal: `src/report.ts` renders a Markdown summary for PR comments and a weekly report.
- Acceptance: snapshot tests.

## M1 Service (target May 2027)

Tasks that need forge-core list it as an external dependency: they wait until forge-core v0.1.0 is tagged and this repo depends on it.

### FH-011 Upload GitHub Action
- Status: done (PR #16)
- Size: M
- Depends on: FH-003
- Goal: `action.yml` (Node 22 action) and `src/action/upload.ts` that globs JUnit files (default `**/junit*.xml`, `**/TEST-*.xml`, configurable), reads run metadata from the standard `GITHUB_*` environment variables, checks the payload with `parseUpload`, and posts it to the ingest URL with the job's OIDC token. Caps the number of files and total bytes, skips symlinks and paths outside the workspace, and never fails the user's job on an upload error unless `fail-on-error: true`.
- Acceptance: tests that run the entry with a fake environment, a temp workspace and a fake `fetch`: files found, caps applied, a symlink skipped, upload error tolerated and reported, and a missing OIDC token (the workflow lacks `permissions: id-token: write`) reported with that hint; `docs/` has a workflow example that sets the permission.

### FH-012 Ingest API with per-installation auth
- Status: done (PR #18)
- Size: M
- Depends on: FH-003, FH-013; external: forge-core v0.1.0 tag
- Goal: `src/ingest/server.ts`: a `node:http` handler for `POST /v1/uploads` that verifies the GitHub Actions OIDC token (issuer, audience, `repository` claim, signature against the cached JWKS), maps the repository to its installation, caps the body size, validates the payload, normalises the JUnit files and stores the observations. Replies 202 with a count; 400/401/413 with a short reason and no echo of the input.
- Acceptance: tests with a locally generated key pair and JWKS for a valid upload, a wrong audience, an expired token, a repo without an installation, an oversized body and invalid XML.

### FH-013 Storage schema and in-memory adapter
- Status: done (PR #17)
- Size: M
- Depends on: FH-003
- Goal: `src/store/types.ts` defines a `ResultStore` (append observations idempotently by run id and attempt, read a test's history by repo and time window, list tests seen on a SHA). `src/store/memory.ts` implements it; `src/store/schema.sql` holds the Postgres tables and indexes sized for about 1 KB per result. The Postgres adapter takes an injected `query(sql, params)` function so the driver choice can be recorded in `docs/PLAN.md` before any runtime dependency is added.
- Acceptance: a shared contract test suite run against the in-memory adapter (re-upload of the same attempt is a no-op, window queries, many repos); the schema file is checked for every column the adapter uses.

### FH-014 Detector job and PR comment
- Status: done (PR #19)
- Size: M
- Depends on: FH-005, FH-007, FH-010, FH-013; external: forge-core v0.1.0 tag
- Goal: `src/jobs/detect.ts` runs after each ingested run: reads recent history from the store, labels tests with FH-005, groups failures with FH-007, and when a pull request's run failed only on tests already known as flaky, posts or updates one sticky comment ("known flaky, safe to rerun") through forge-core's GitHub client.
- Acceptance: tests with the in-memory store and forge-core's fake HTTP client for a known-flaky failure (comment), a new failure (no comment), a re-run (comment updated, not duplicated) and a push run with no PR.

### FH-015 Failure explainer with the forge-core LLM layer
- Status: review (PR #20)
- Size: M
- Depends on: FH-007; external: forge-core v0.1.0 tag
- Goal: `src/explain/explain.ts` builds a budgeted, guarded prompt for a new cluster (failure samples and test source wrapped with `asUntrustedData`) and parses a JSON answer `{ category: timing|ordering|shared-state|network|randomness|resource|unknown, confidence, evidence: [{ sample, quote }] }`, validated with forge-core's schema module. Quotes must appear in the samples; ones that don't are dropped. Only new clusters are explained.
- Acceptance: tests with forge-core's fake provider for a valid answer, invalid JSON, a made-up quote (dropped), a budget refusal and a cluster that was already explained (no call).

### FH-016 Quarantine PR and tracking issue
- Status: todo
- Size: M
- Depends on: FH-009, FH-014; external: forge-core v0.1.0 tag
- Goal: `src/jobs/quarantine.ts` opens a tracking issue for a flaky test, then a branch and PR that applies the FH-009 edit with the issue number and an expiry date (default 14 days), and opens an un-quarantine PR once the date passes or the test is stable again. Off unless the repo's config enables it; never more than a configured number of open quarantine PRs.
- Acceptance: tests with forge-core's fake HTTP client for open, skip when disabled, the open-PR cap, and expiry leading to an un-quarantine PR.

## M2 Launch (24 May 2027)

AI explanations and quarantine PRs are FH-015 and FH-016. These cover the dashboard, repository config, weekly report and launch docs.

### FH-017 Trend and wasted-time series
- Status: todo
- Size: S
- Depends on: FH-008
- Goal: `src/stats/trends.ts`: from stored observations, per ISO week and per repository, the number of flaky tests, their failure count and the estimated CI time wasted (FH-008), with weeks without runs shown as gaps and too-small samples marked. Pure, no I/O.
- Acceptance: table tests across a year boundary, empty weeks, time zones (UTC weeks), missing durations and a large history in linear time.

### FH-018 Repository settings: schema and defaults
- Status: todo
- Size: S
- Depends on: FH-005
- Goal: `src/config.ts`: a validated settings object (detection window and minimum sample, quarantine on or off, expiry days, open-PR cap, explanations on or off and their budget) with safe defaults: quarantine and explanations off. Validate with forge-core's schema module (adding the Git dependency on a release tag if the repo has none yet). Reading `.flakehound.yml` waits for a forge-core release with the YAML parser.
- Acceptance: tests for defaults, each limit, unknown keys rejected with a readable path, and error messages that never echo values.

### FH-019 Dashboard pages
- Status: todo
- Size: M
- Depends on: FH-013, FH-017
- Goal: `src/dashboard/build.ts` writes a static per-repository page from the store: the FH-008 ranking, wasted hours and the FH-017 trends as an accessible table with a simple inline SVG chart. All test names and messages are untrusted and escaped; no third-party scripts or fonts.
- Acceptance: tests for hostile test names (escaped), an empty repository, a long list capped with a count, and no `<script>` in the output.

### FH-020 Quick start, privacy and self-hosting docs
- Status: todo
- Size: S
- Depends on: FH-011, FH-016
- Goal: `docs/quickstart.md` (add the Action, set permissions, read the first report), `docs/privacy.md` (what is uploaded and stored, per PLAN's privacy rule) and `docs/self-hosting.md` (the Postgres schema and settings), linked from the README.
- Acceptance: a test checks relative links, and that the workflow example's inputs match `action.yml`.

## Documentation (owner request, 25 Dec 2026)

These two tasks belong to no milestone and do not hold up a release. The docs describe the code on `main` when the PR opens. Anything that is not built yet is labelled **Planned** with its task id, and is never shown as working. Commands and code samples in the docs must run against today's code. A chart may only show numbers that a command in this repository printed, with that command, the commit and the date under the chart; with no measured data, there is no chart.

### FH-D1 Onboarding docs
- Status: todo
- Size: M
- Depends on: none
- Goal: a README "Quick start" that runs today's library on JUnit files: normalise a report with `normaliseJunit`, turn runs into observations, detect flaky tests with `detectFlaky`, rank them with `rankFlaky`, group failures with `groupFailures`, and print `renderWeeklyReport`. `src/index.ts` exports only `VERSION` today, so the docs import from module paths, or this task also exports the public functions (with a test). New pages in `docs/`, linked from the README:
  - `getting-started.md`: Node 22.18+ and running from source.
  - `configuration.md`: the `detectFlaky` settings (`minRuns`, `minFlipRate`, `minFailureRate`, `confidence`) and the quarantine note format.
  - `troubleshooting.md`: XML the parser refuses, unknown frameworks, and too few runs to decide.
  - `architecture.md`: Mermaid diagrams of the modules and of the main flow (upload → parse → detect → cluster → explain → act).
  The upload Action, ingest API, storage, PR comments, AI explanations and the dashboard (FH-011 to FH-019) are labelled Planned. FH-020 later adds the quick start for the hosted flow.
- Acceptance: a test checks every relative link and anchor in `README.md` and `docs/`. Each Mermaid block uses `flowchart`, `sequenceDiagram`, `classDiagram` or `stateDiagram-v2`, and the PR says it rendered with `mmdc`. Every code sample is a file run by a test on JUnit fixtures in `test/fixtures/`.

### FH-D2 Use-case guide
- Status: todo
- Size: M
- Depends on: none
- Goal: `docs/use-cases.md`, linked from the README:
  - **Individual developer:** download JUnit artefacts from recent Actions runs, find the flaky tests, and quarantine one with the Jest/Vitest, pytest or Go edits or the pytest quarantine list (`docs/quarantine.md`).
  - **Enterprise team:** a quarantine policy with expiry dates and tracking issues, wasted-time estimates for planning, and what is uploaded and kept.
  Each scenario has an example that runs today, rollout steps, and permissions and privacy notes (test names and traces only). The hosted parts are labelled Planned. Charts follow the section rule above, for example a ranking computed from the committed fixtures.
- Acceptance: the examples are files run by a test. A chart's numbers match what the example prints. Links are checked as in FH-D1.
