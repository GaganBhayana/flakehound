import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { groupFailures, type TestFailures } from './cluster/group.ts';
import type { TestResult } from './junit/normalise.ts';
import type { Observation, RunMeta } from './model.ts';
import { detectFlaky, type TestVerdict } from './stats/detect.ts';
import { rankFlaky, type FlakeRanking } from './stats/rank.ts';
import { codeSpan, formatMinutes, MAX_MESSAGE_LENGTH, renderPrSummary, renderWeeklyReport, type WeeklyReportInput } from './report.ts';

const FIXTURES = new URL('../test/fixtures/report/', import.meta.url);
const MINUTE = 60_000;

/**
 * Compares `actual` with the snapshot file. Run with `UPDATE_SNAPSHOTS=1` to rewrite the
 * snapshots, then review the diff.
 */
function matchesSnapshot(actual: string, name: string): void {
  const url = new URL(name, FIXTURES);
  if (process.env.UPDATE_SNAPSHOTS === '1') writeFileSync(url, actual);
  assert.equal(actual, readFileSync(url, 'utf8'));
}

/** A test as it appears in every run. */
interface TestDef {
  readonly id: string;
  readonly name: string;
  readonly file?: string;
  readonly message?: string;
  readonly stack?: string;
}

const HOSTILE_NAME = 'renders `<img src=x onerror=alert(1)>` | @octocat fixes #1 [click](https://evil.example)\n## **owned**';

const TESTS: Record<string, TestDef> = {
  pool: {
    id: 'pool',
    name: 'retries the connection pool',
    file: 'tests/db.test.ts',
    message: 'Timeout of 5000ms exceeded at 2026-12-03T10:00:01Z',
    stack: 'Error: Timeout of 5000ms exceeded\n    at Pool.acquire (/home/runner/work/app/app/src/db/pool.ts:42:7)\n    at Context.<anonymous> (/home/runner/work/app/app/tests/db.test.ts:10:3)',
  },
  cache: { id: 'cache', name: 'expires cache entries', file: 'tests/cache.test.ts', message: 'expected 3 to equal 2' },
  hostile: { id: 'hostile', name: HOSTILE_NAME, message: 'got ``` </details> \u202Eevil\u202C @everyone\r\nsecond line' },
  migrate: { id: 'migrate', name: 'runs migrations', file: 'tests/migrate.test.ts', message: 'relation "users" does not exist' },
  steady: { id: 'steady', name: 'adds numbers' },
};

/**
 * Builds a job history from one pattern character per run and test: `P` passed, `F` failed,
 * `R` failed and then passed when the run was re-run (attempt 2), `-` absent. Attempt 2
 * repeats every other result of the run.
 */
function history(patterns: Record<string, string>, repo = 'acme/app'): Observation[] {
  const observations: Observation[] = [];
  const length = Math.max(...Object.values(patterns).map((p) => p.length));
  for (let i = 0; i < length; i++) {
    const runId = 500 + i;
    const cells = Object.entries(patterns).filter(([, p]) => p[i] !== undefined && p[i] !== '-');
    const attempts = cells.some(([, p]) => p[i] === 'R') ? [1, 2] : [1];
    for (const attempt of attempts) {
      const meta: RunMeta = {
        repo, workflow: 'ci', job: 'test', runId, attempt, sha: runId.toString(16).padStart(40, '0'), branch: 'main', os: 'linux',
        startedAt: new Date(Date.UTC(2026, 11, 1) + i * 3 * 60 * MINUTE + attempt * 20 * MINUTE).toISOString(),
      };
      for (const [id, p] of cells) {
        const def = TESTS[id] as TestDef;
        const failed = p[i] === 'F' || (p[i] === 'R' && attempt === 1);
        const result: TestResult = {
          id, suite: 'suite', name: def.name, status: failed ? 'failed' : 'passed', durationMs: 1000,
          ...(def.file === undefined ? {} : { file: def.file }),
          ...(failed && def.message !== undefined ? { message: def.message } : {}),
          ...(failed && def.stack !== undefined ? { stack: def.stack } : {}),
        };
        observations.push({ meta, result });
      }
    }
  }
  return observations;
}

const WEEK = history({
  pool: 'PRPRPPRPPRPP',
  cache: 'PPPPPRPPPPPP',
  hostile: 'PPRPPPPPPPPP',
  migrate: 'PPPPPPFFFFFF',
  steady: 'PPPPPPPPPPPP',
});
/** Attempt 1 takes 8 minutes, a re-run 3 minutes. */
const jobDurationMs = (meta: RunMeta): number => (meta.attempt === 1 ? 8 : 3) * MINUTE;

function weekInput(observations: readonly Observation[] = WEEK): WeeklyReportInput {
  const verdicts = detectFlaky(observations);
  return {
    repo: 'acme/app',
    from: '2026-12-01',
    to: '2026-12-07',
    verdicts,
    ranking: rankFlaky(verdicts, observations, { jobDurationMs }),
    failures: groupFailures(observations, { rootDir: '/home/runner/work/app/app' }),
  };
}

/** The failures of one pull-request run in which the given tests failed. */
function prRun(ids: readonly string[]): TestFailures[] {
  return groupFailures(history(Object.fromEntries(ids.map((id) => [id, 'F'])), 'acme/app'), { rootDir: '/home/runner/work/app/app' });
}

describe('renderWeeklyReport', () => {
  it('matches the weekly snapshot', () => {
    const input = weekInput();
    assert.deepEqual(input.verdicts.filter((v) => v.label === 'flaky').map((v) => v.test.id).sort(), ['cache', 'hostile', 'pool']);
    assert.deepEqual(input.verdicts.filter((v) => v.label === 'broken').map((v) => v.test.id), ['migrate']);
    matchesSnapshot(renderWeeklyReport(input), 'weekly.md');
  });

  it('matches the snapshot for a week with nothing to report', () => {
    matchesSnapshot(renderWeeklyReport(weekInput(history({ steady: 'PPPPPPPPPPPP' }))), 'weekly-empty.md');
  });

  it('lists flaky tests without job timings and counts what the limits leave out', () => {
    const input = weekInput();
    const ranking: FlakeRanking = {
      ranked: input.ranking.ranked,
      unranked: [
        { repo: 'acme/app', test: { id: 'u1', suite: 's', name: 'untimed one' }, reason: 'flip-rate', runs: 20, failures: 4, failedJobs: 4 },
        { repo: 'acme/app', test: { id: 'u2', suite: 's', name: 'untimed two' }, reason: 'same-sha', runs: 2, failures: 1, failedJobs: 0 },
      ],
      failedJobs: input.ranking.failedJobs + 4,
      untimedFailedJobs: 4,
      wastedMinutes: input.ranking.wastedMinutes,
    };
    matchesSnapshot(renderWeeklyReport({ ...input, ranking }, { maxTests: 1, maxClusters: 1 }), 'weekly-limited.md');
  });

  it('leaves out other repositories', () => {
    const mixed = [...WEEK, ...history({ cache: 'RRRRRRRRRRRR' }, 'other/repo')];
    const verdicts = detectFlaky(mixed);
    const report = renderWeeklyReport({
      ...weekInput(),
      verdicts,
      ranking: rankFlaky(verdicts, WEEK, { jobDurationMs }),
      failures: groupFailures(mixed),
    });
    assert.equal(report, renderWeeklyReport(weekInput()));
  });

  it('refuses malformed periods and limits', () => {
    const input = weekInput();
    assert.throws(() => renderWeeklyReport({ ...input, from: '2026-12-08' }), /after/);
    assert.throws(() => renderWeeklyReport({ ...input, to: '2026-02-30' }), /YYYY-MM-DD/);
    assert.throws(() => renderWeeklyReport({ ...input, from: '1 Dec 2026' }), /YYYY-MM-DD/);
    assert.throws(() => renderWeeklyReport(input, { maxTests: 0 }), /maxTests/);
    assert.throws(() => renderWeeklyReport(input, { maxClusters: 1.5 }), /maxClusters/);
  });
});

describe('renderPrSummary', () => {
  const { verdicts } = weekInput();

  it('says safe to rerun when every failed test is known flaky', () => {
    const summary = renderPrSummary({ failures: prRun(['pool', 'cache']), verdicts });
    assert.deepEqual([summary.knownFlaky, summary.other, summary.safeToRerun], [2, 0, true]);
    matchesSnapshot(summary.markdown, 'pr-known-flaky.md');
  });

  it('lists new and broken failures first when some failures are not known flaky', () => {
    const summary = renderPrSummary({ failures: prRun(['pool', 'migrate', 'steady', 'hostile']), verdicts });
    assert.deepEqual([summary.knownFlaky, summary.other, summary.safeToRerun], [2, 2, false]);
    matchesSnapshot(summary.markdown, 'pr-mixed.md');
  });

  it('matches the snapshot for a single new failure', () => {
    const summary = renderPrSummary({ failures: prRun(['steady']), verdicts });
    assert.deepEqual([summary.knownFlaky, summary.other, summary.safeToRerun], [0, 1, false]);
    matchesSnapshot(summary.markdown, 'pr-new-failure.md');
  });

  it('says there is nothing to rerun when no test failed', () => {
    const summary = renderPrSummary({ failures: [], verdicts });
    assert.equal(summary.safeToRerun, false);
    assert.equal(summary.markdown, '### FlakeHound: no failed tests\n\nNo test failed in this run.\n');
  });

  it('says "the other one" when one failure is known flaky and one is not', () => {
    const summary = renderPrSummary({ failures: prRun(['pool', 'steady']), verdicts });
    assert.deepEqual([summary.knownFlaky, summary.other], [1, 1]);
    assert.match(summary.markdown, /^1 failed test is known to be flaky, but the other one may come from this change\.$/m);
    const two = renderPrSummary({ failures: prRun(['pool', 'steady', 'migrate']), verdicts });
    assert.match(two.markdown, /but the others may come/);
  });

  it('matches tests to verdicts by repository too', () => {
    const elsewhere = groupFailures(history({ pool: 'F' }, 'other/repo'));
    assert.equal(renderPrSummary({ failures: elsewhere, verdicts }).safeToRerun, false);
  });

  it('counts the tests past maxTests', () => {
    const summary = renderPrSummary({ failures: prRun(['pool', 'cache', 'hostile']), verdicts }, { maxTests: 2 });
    assert.match(summary.markdown, /^- …and 1 more\.$/m);
    assert.equal(summary.markdown.match(/^- /gm)?.length, 3);
    assert.throws(() => renderPrSummary({ failures: [], verdicts }, { maxTests: -1 }), /maxTests/);
  });
});

describe('codeSpan', () => {
  it('keeps hostile text inside one code span on one line', () => {
    const shown = codeSpan(HOSTILE_NAME);
    assert.equal(shown, '``renders `<img src=x onerror=alert(1)>` | @octocat fixes #1 [click](https://evil.example) ## **owned**``');
    assert.ok(!shown.includes('\n'));
  });

  it('uses a fence longer than any backtick run and pads text that touches the fence', () => {
    assert.equal(codeSpan('a ``` b'), '````a ``` b````');
    assert.equal(codeSpan('`x`'), '`` `x` ``');
  });

  it('escapes pipes only in table cells', () => {
    assert.equal(codeSpan('a|b', 100, true), '`a\\|b`');
    assert.equal(codeSpan('a|b'), '`a|b`');
  });

  it('drops control characters and bidirectional overrides', () => {
    assert.equal(codeSpan('a\u202Eb\u2066c\r\n\td\u0000e'), '`a b c d e`');
  });

  it('cuts long text without splitting a surrogate pair', () => {
    const shown = codeSpan('x'.repeat(MAX_MESSAGE_LENGTH + 50));
    assert.equal(shown.length, MAX_MESSAGE_LENGTH + 2);
    assert.ok(shown.endsWith('…`'));
    assert.equal(codeSpan('ab😀cd', 4), '`ab…`');
  });

  it('refuses a max that is not a positive whole number', () => {
    for (const max of [0, -1, 1.5, Number.NaN]) assert.throws(() => codeSpan('hello', max), /max must be/, String(max));
    assert.equal(codeSpan('hello', 1), '`…`');
  });

  it('shows empty text as (none)', () => {
    assert.equal(codeSpan(' \n '), '(none)');
  });
});

describe('formatMinutes', () => {
  it('formats durations for people', () => {
    const cases: [number, string][] = [
      [0, '0 min'], [-1, '0 min'], [Number.NaN, '0 min'], [0.4, 'under 1 min'], [1, '1 min'], [2.46, '2.5 min'],
      [9.96, '10 min'], [42.4, '42 min'], [59.6, '1 h'], [125, '2 h 5 min'], [180, '3 h'],
    ];
    for (const [minutes, text] of cases) assert.equal(formatMinutes(minutes), text, String(minutes));
  });
});

/** Every verdict's test is shown by name somewhere in the weekly report. */
it('weekly report names every flaky and broken test', () => {
  const input = weekInput();
  const report = renderWeeklyReport(input);
  for (const verdict of input.verdicts.filter((v: TestVerdict) => v.label === 'flaky' || v.label === 'broken')) {
    assert.ok(report.includes(codeSpan(verdict.test.name, 200, true)) || report.includes(codeSpan(verdict.test.name, 200)), verdict.test.id);
  }
});
