import type { TestResult, TestStatus } from '../junit/normalise.ts';
import type { Observation, RunMeta, RunnerOs } from '../model.ts';
import { checkWindow, type AppendResult, type HistoryQuery, type ResultStore, type ShaQuery } from './types.ts';

/**
 * Runs one parameterised statement (`$1`, `$2`, …) and returns its rows, like `pg`'s
 * `client.query`. Injected so no database driver is a dependency yet.
 */
export type Query = (sql: string, params: readonly unknown[]) => Promise<{ readonly rows: readonly Record<string, unknown>[] }>;

/** Columns each table must have for this adapter; `schema.sql` is checked against it. */
export const USED_COLUMNS = {
  uploads: ['id', 'repo', 'run_id', 'attempt', 'job', 'os', 'workflow', 'sha', 'branch', 'started_at'],
  tests: ['repo', 'test_id', 'suite', 'classname', 'name', 'file'],
  results: ['upload_id', 'position', 'test_id', 'status', 'duration_ms', 'rerun_failures', 'message', 'stack', 'output'],
} as const;

/** Stores one upload, its new test names and its results in one statement, so it is all or nothing. */
export const APPEND_SQL = `WITH up AS (
  INSERT INTO uploads (repo, run_id, attempt, job, os, workflow, sha, branch, started_at)
  VALUES ($1::text, $2::bigint, $3::integer, $4::text, $5::text, $6::text, $7::text, $8::text, $9::timestamptz)
  ON CONFLICT (repo, run_id, attempt, job, os) DO NOTHING
  RETURNING id
), r AS (
  SELECT (e.position - 1)::integer AS position, e.value->>'test_id' AS test_id, e.value->>'suite' AS suite,
    e.value->>'classname' AS classname, e.value->>'name' AS name, e.value->>'file' AS file,
    e.value->>'status' AS status, (e.value->>'duration_ms')::integer AS duration_ms,
    (e.value->>'rerun_failures')::integer AS rerun_failures, e.value->>'message' AS message,
    e.value->>'stack' AS stack, e.value->>'output' AS output
  FROM jsonb_array_elements($10::jsonb) WITH ORDINALITY AS e(value, position)
), t AS (
  INSERT INTO tests (repo, test_id, suite, classname, name, file)
  SELECT DISTINCT ON (r.test_id) $1::text, r.test_id, r.suite, r.classname, r.name, r.file FROM r CROSS JOIN up
  ON CONFLICT (repo, test_id) DO NOTHING
), ins AS (
  INSERT INTO results (upload_id, position, test_id, status, duration_ms, rerun_failures, message, stack, output)
  SELECT up.id, r.position, r.test_id, r.status, r.duration_ms, r.rerun_failures, r.message, r.stack, r.output
  FROM up CROSS JOIN r
  RETURNING 1
)
SELECT (SELECT count(*) FROM up)::integer AS stored, (SELECT count(*) FROM ins)::integer AS results`;

/** One repository's observations in a window, optionally for some tests only. */
export const HISTORY_SQL = `SELECT u.repo, u.workflow, u.job, u.run_id, u.attempt, u.sha, u.branch, u.os,
  to_char(u.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at,
  r.test_id, t.suite, t.classname, t.name, t.file, r.status, r.duration_ms, r.rerun_failures, r.message, r.stack, r.output
FROM uploads u
JOIN results r ON r.upload_id = u.id
JOIN tests t ON t.repo = u.repo AND t.test_id = r.test_id
WHERE u.repo = $1::text AND u.started_at >= $2::timestamptz AND u.started_at < $3::timestamptz
  AND ($4::text[] IS NULL OR r.test_id = ANY($4::text[]))
ORDER BY u.started_at, u.id, r.position`;

/** Distinct test ids seen on one commit of one repository. */
export const SHA_SQL = `SELECT DISTINCT r.test_id FROM uploads u JOIN results r ON r.upload_id = u.id
WHERE u.repo = $1::text AND u.sha = $2::text ORDER BY r.test_id`;

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function toObservation(row: Record<string, unknown>): Observation {
  const meta: RunMeta = {
    repo: String(row['repo']),
    workflow: String(row['workflow']),
    job: String(row['job']),
    runId: Number(row['run_id']),
    attempt: Number(row['attempt']),
    sha: String(row['sha']),
    branch: String(row['branch']),
    os: String(row['os']) as RunnerOs,
    startedAt: String(row['started_at']),
  };
  const optional: Partial<Record<'classname' | 'file' | 'message' | 'stack' | 'output', string>> = {};
  for (const key of ['classname', 'file', 'message', 'stack', 'output'] as const) {
    const value = optionalText(row[key]);
    if (value !== undefined) optional[key] = value;
  }
  const rerun = row['rerun_failures'];
  const result: TestResult = {
    id: String(row['test_id']),
    suite: String(row['suite']),
    name: String(row['name']),
    status: String(row['status']) as TestStatus,
    durationMs: Number(row['duration_ms']),
    ...optional,
    ...(rerun === null || rerun === undefined ? {} : { rerunFailures: Number(rerun) }),
  };
  return { meta, result };
}

/**
 * A {@link ResultStore} on PostgreSQL with the tables in `src/store/schema.sql`, through an
 * injected {@link Query}. Values are always passed as parameters, never put into SQL text.
 * Database errors reject the returned promise.
 */
export function createPostgresStore(query: Query): ResultStore {
  return {
    async append(meta: RunMeta, results: readonly TestResult[]): Promise<AppendResult> {
      const rows = results.map((r) => ({
        test_id: r.id,
        suite: r.suite,
        classname: r.classname ?? null,
        name: r.name,
        file: r.file ?? null,
        status: r.status,
        duration_ms: r.durationMs,
        rerun_failures: r.rerunFailures ?? null,
        message: r.message ?? null,
        stack: r.stack ?? null,
        output: r.output ?? null,
      }));
      const params = [meta.repo, meta.runId, meta.attempt, meta.job, meta.os, meta.workflow, meta.sha, meta.branch, meta.startedAt, JSON.stringify(rows)];
      const { rows: [row] } = await query(APPEND_SQL, params);
      return { stored: Number(row?.['stored'] ?? 0) > 0, results: Number(row?.['results'] ?? 0) };
    },

    async history(q: HistoryQuery): Promise<Observation[]> {
      checkWindow(q.window);
      const { rows } = await query(HISTORY_SQL, [q.repo, q.window.from, q.window.to, q.testIds ? [...q.testIds] : null]);
      return rows.map(toObservation);
    },

    async testsOnSha(q: ShaQuery): Promise<string[]> {
      const { rows } = await query(SHA_SQL, [q.repo, q.sha.toLowerCase()]);
      return rows.map((row) => String(row['test_id']));
    },
  };
}
