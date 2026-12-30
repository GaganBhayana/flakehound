# FlakeHound plan

**Find it, explain it, fix it or quarantine it, automatically.**

FlakeHound ingests JUnit XML test results from every GitHub Actions run, detects flaky tests statistically, groups their failure signatures, explains the likely root cause with AI, and opens quarantine or fix PRs.

## Why

Flaky tests waste CI time and teach teams to ignore red builds. Paid tools (Trunk, BuildPulse, Mergify) are good but closed; open-source tools cover one framework. Nobody combines statistics, clustering, AI explanations and action in a free, cross-language tool.

## Functional requirements

MVP (launch 24 May 2027):

1. **Ingest:** a GitHub Action uploads JUnit XML plus run metadata (repo, workflow, job, run attempt, commit SHA, branch, runner OS) after each run.
2. **Parse:** JUnit XML from Jest, Vitest, pytest, Go (gotestsum), JUnit/Surefire, RSpec.
3. **Detect:** a test is flaky when it both passes and fails on the same commit (including reruns), or its flip rate across recent runs is significant. Score with Wilson intervals; require a minimum sample.
4. **Cluster:** group failures by normalised signature (strip numbers, paths, timestamps, hex ids from messages and stack frames).
5. **Explain:** for each new cluster, a guarded model call with the failure samples and the test source suggests a cause category (timing, ordering, shared state, network, randomness, resource) with confidence and evidence.
6. **Act:** PR comment ("known flaky, safe to rerun"), quarantine PR with an expiry date and tracking issue, or a fix PR for common patterns.
7. **Dashboard:** per-repo flakiness ranking, hours of CI wasted, trends.

Later: fix templates (fake timers, waits, isolation), Slack and Jira hooks, a public open-source flaky leaderboard.

## Non-functional requirements

| Area | Requirement |
| --- | --- |
| Accuracy | Statistical detection works with no model; AI is optional and always shows confidence |
| Cost | About 1 KB stored per test result; model calls only for new clusters |
| Privacy | Test names and traces only; source read inside the user's Actions |
| Scale | 1M test results per day on one small Postgres |

## Architecture

```
Action (upload) ─► ingest API ─► parse + normalise ─► store results ─► detector (stats) ─► clusterer ─► explainer (llm) ─► actions (comment, quarantine PR, issue)
```

Pure logic in `src/junit/`, `src/stats/`, `src/cluster/`, `src/quarantine/`; I/O on forge-core.

Ingest (`src/ingest/`): `createIngestHandler` is a `node:http` handler for `POST /v1/uploads`. The bearer token must be a GitHub Actions OIDC token (RS256, checked against GitHub's JWKS, fetched through forge-core's HTTP client and cached for an hour; issuer, audience, expiry and the `repository`, `run_id` and `run_attempt` claims must match the payload), and the app must be installed on the repository. The body is capped (about 101 MB by default: twice the 50 MB of reports the Action may send, since JSON escaping can double them), checked with `parseUpload`, every report is normalised, and only then are the results stored; an error in the `onStored` hook (which queues the detector job) does not fail a stored upload. Replies are 202 `{ accepted, stored }` or 400/401/413 with a fixed reason that never quotes the request. The XML parser refuses characters XML forbids (a literal NUL, other C0 controls, U+FFFE/U+FFFF, lone surrogates), so they never reach storage.

Storage (`src/store/`): a `ResultStore` interface with an in-memory adapter and a PostgreSQL adapter over the tables in `src/store/schema.sql`. The PostgreSQL adapter takes an injected `query(sql, params)` function, so no database driver is a dependency yet; the driver is chosen (and recorded here) when a deployment wires the ingest server to PostgreSQL. Uploads are kept once per repository, run id, attempt, job and runner OS, so matrix legs that share a job id and OS keep only the first upload until the payload carries the matrix values.

Detector job (`src/jobs/detect.ts`): `runDetectJob(meta, { store, rest, botLogin })` runs after an upload is stored. It reads 30 days of the repository's history, labels tests with `detectFlaky` from results before this run attempt only, leaving out the pull request's own runs (a test the change made flaky is not "known flaky", so it gets no "safe to rerun"), and groups this attempt's failures. For a pull request run (`<number>/merge`) whose failed tests are all known flaky it creates or updates one sticky comment (marker `<!-- flakehound:pr-summary -->`, only the bot's own comment counts) through forge-core's `upsertStickyComment`. A new failure creates no comment, but an existing FlakeHound comment is updated so it stops saying "safe to rerun". Push runs and runs without failures do nothing.

Explainer (`src/explain/explain.ts`): `explainCluster(input, { provider, ledger, explained })` asks a model for the likely cause of one cluster of a test. Clusters are identified by `explanationKey` (repository, test id, signature key); one whose key is in `explained` makes no call, so only new clusters cost anything. Up to 5 failure samples (4,000 characters each), the test source (8,000 characters) and the test's names are each fenced with forge-core's `asUntrustedData`, and cut after they are neutralised, so NFKC expansion cannot grow the prompt past those caps; the request goes through the run's `BudgetLedger` and forge-core's `completeJson`, and the answer must be `{ category, confidence, evidence: [{ sample, quote }] }` with a closed category list and a confidence from 0 to 1. A quote is kept only when it is an exact single-line substring of the numbered sample it names, as the model was shown it; others are dropped and counted. Budget refusals, provider errors and invalid answers come back as a `failed` outcome with a fixed message that never quotes the answer or the inputs, and with the attempts and cost already paid for that cluster, so a failed explanation never looks free.

## Milestones

| Milestone | Target | Scope |
| --- | --- | --- |
| M0 Foundation | Feb–Apr 2027 (rotation) | Minimal XML parser, JUnit normaliser for 6 frameworks, Wilson scoring, flip detection, signature normaliser and clustering, quarantine file generators |
| M1 Service | May 2027 | Upload Action, ingest API, storage, detector job, PR comments |
| M2 Launch | 24 May 2027 | AI explanations, quarantine PRs, dashboard, launch |
