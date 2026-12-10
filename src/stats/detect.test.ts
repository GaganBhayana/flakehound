import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TestResult, TestStatus } from '../junit/normalise.ts';
import type { Observation, RunMeta } from '../model.ts';
import { DEFAULT_DETECT_OPTIONS, detectFlaky, MAX_MIXED_SHAS, type FlakeLabel, type TestVerdict } from './detect.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

/** One job's result for test `id`, run `n` minutes after the start of the history. */
interface Step {
  readonly status: TestStatus;
  readonly sha?: string;
  readonly branch?: string;
  readonly os?: RunMeta['os'];
  readonly job?: string;
  readonly repo?: string;
  readonly runId?: number;
  readonly attempt?: number;
  readonly reruns?: number;
  readonly id?: string;
}

function observation(step: Step, n: number): Observation {
  const meta: RunMeta = {
    repo: step.repo ?? 'acme/app',
    workflow: 'ci',
    job: step.job ?? 'test',
    runId: step.runId ?? 1000 + n,
    attempt: step.attempt ?? 1,
    sha: step.sha ?? n.toString(16).padStart(40, '0'),
    branch: step.branch ?? 'main',
    os: step.os ?? 'linux',
    startedAt: new Date(Date.UTC(2026, 11, 1) + n * 60_000).toISOString(),
  };
  const id = step.id ?? '0123456789abcdef';
  const result: TestResult = {
    id,
    suite: 'math',
    name: `adds ${id}`,
    status: step.status,
    durationMs: 5,
    ...(step.reruns === undefined ? {} : { rerunFailures: step.reruns }),
  };
  return { meta, result };
}

/** Observations from a pattern such as `PPFP`: P passed, F failed, E error, S skipped, each on its own commit. */
function history(pattern: string, base: Omit<Step, 'status'> = {}, offset = 0): Observation[] {
  const statuses: Record<string, TestStatus> = { P: 'passed', F: 'failed', E: 'error', S: 'skipped' };
  return [...pattern].map((c, i) => observation({ ...base, status: statuses[c] as TestStatus }, offset + i));
}

function only(observations: readonly Observation[], options = {}): TestVerdict {
  const verdicts = detectFlaky(observations, options);
  assert.equal(verdicts.length, 1);
  return verdicts[0] as TestVerdict;
}

describe('detectFlaky', () => {
  const table: { name: string; observations: Observation[]; label: FlakeLabel; reason: string }[] = [
    {
      name: 'a rerun on the same SHA that passes after a failure',
      observations: [observation({ status: 'failed', sha: SHA_A, runId: 7, attempt: 1 }, 0), observation({ status: 'passed', sha: SHA_A, runId: 7, attempt: 2 }, 1)],
      label: 'flaky',
      reason: 'same-sha',
    },
    {
      name: 'a pass and an error on the same SHA in separate runs',
      observations: [observation({ status: 'passed', sha: SHA_A }, 0), observation({ status: 'error', sha: SHA_A }, 1)],
      label: 'flaky',
      reason: 'same-sha',
    },
    {
      name: 'a Surefire pass after failed in-job retries',
      observations: [observation({ status: 'passed', reruns: 2 }, 0)],
      label: 'flaky',
      reason: 'same-sha',
    },
    {
      name: 'a test that always fails, retried on every SHA',
      observations: [...history('FFFFFF'), observation({ status: 'failed', sha: SHA_A, attempt: 1 }, 10), observation({ status: 'failed', sha: SHA_A, attempt: 2 }, 11), observation({ status: 'failed', reruns: 3 }, 12)],
      label: 'broken',
      reason: 'failing',
    },
    {
      name: 'a test that broke at one commit and keeps failing',
      observations: history('PPPPPPPPPPPPFFFF'),
      label: 'broken',
      reason: 'failing',
    },
    {
      name: 'a test that broke and was fixed again',
      observations: history('PPPPPPFFFFFPPPPP'),
      label: 'stable',
      reason: 'recovered',
    },
    {
      name: 'a test that passes and fails back and forth across commits',
      observations: history('PPFPPFPPPFPFPPFP'),
      label: 'flaky',
      reason: 'flip-rate',
    },
    {
      name: 'a test that always passes',
      observations: history('PPPPPPPPPPPP'),
      label: 'stable',
      reason: 'no-failures',
    },
    {
      name: 'a single failure among many passes',
      observations: history(`${'P'.repeat(60)}F${'P'.repeat(60)}`),
      label: 'stable',
      reason: 'rare-failures',
    },
    {
      name: 'too few runs to judge',
      observations: history('PFPFP'),
      label: 'insufficient-data',
      reason: 'too-few-runs',
    },
    {
      name: 'too few runs once skips are left out',
      observations: history('PSSSSSSSSSSSSSFP'),
      label: 'insufficient-data',
      reason: 'too-few-runs',
    },
    {
      name: 'only skipped results',
      observations: history('SSSSSSSSSSSS'),
      label: 'insufficient-data',
      reason: 'too-few-runs',
    },
  ];

  for (const row of table) {
    it(`labels ${row.name} ${row.label} (${row.reason})`, () => {
      const verdict = only(row.observations);
      assert.deepEqual([verdict.label, verdict.reason], [row.label, row.reason]);
    });
  }

  it('calls same-SHA pass and fail flaky even below the minimum sample', () => {
    const verdict = only([observation({ status: 'failed', sha: SHA_A }, 0), observation({ status: 'passed', sha: SHA_A }, 1)], { minRuns: 50 });
    assert.equal(verdict.label, 'flaky');
    assert.deepEqual(verdict.mixedShas, [SHA_A]);
  });

  it('does not call a pass on Linux and a failure on Windows of one SHA flaky', () => {
    const observations = [
      ...history('PPPPPPPPPP', { os: 'linux' }),
      ...history('FFFFFFFFFF', { os: 'windows' }),
    ].map((o, i) => ({ ...o, meta: { ...o.meta, sha: `${(i % 10).toString(16)}`.repeat(40) } }));
    const verdict = only(observations);
    assert.deepEqual(verdict.mixedShas, []);
    assert.notEqual(verdict.label, 'flaky');
  });

  /** Ten runs of one matrix: each run's Linux and Windows jobs on one SHA, in the given start order. */
  function matrix(linux: string, windows: string, windowsFirst: boolean): Observation[] {
    const observations: Observation[] = [];
    for (let i = 0; i < linux.length; i++) {
      const sha = i.toString(16).padStart(40, '0');
      const jobs = [history(linux[i] as string, { os: 'linux', sha, runId: 100 + i }, 2 * i), history(windows[i] as string, { os: 'windows', sha, runId: 100 + i }, 2 * i)];
      // Same run, so only the start time orders the two jobs.
      const [first, second] = windowsFirst ? [jobs[1], jobs[0]] : jobs;
      observations.push(...(first as Observation[]), ...(second as Observation[]).map((o) => ({ ...o, meta: { ...o.meta, startedAt: new Date(Date.parse(o.meta.startedAt) + 1000).toISOString() } })));
    }
    return observations;
  }

  it('labels a test that always fails on Windows broken whichever matrix job started last', () => {
    for (const windowsFirst of [false, true]) {
      const verdict = only(matrix('PPPPPPPPPP', 'FFFFFFFFFF', windowsFirst));
      assert.deepEqual([verdict.label, verdict.reason], ['broken', 'failing'], `windowsFirst=${windowsFirst}`);
    }
  });

  it('keeps a test broken when it was fixed on Linux but still fails on Windows', () => {
    for (const windowsFirst of [false, true]) {
      const verdict = only(matrix('FFFFFFPPPP', 'FFFFFFFFFF', windowsFirst));
      assert.deepEqual([verdict.label, verdict.reason], ['broken', 'failing'], `windowsFirst=${windowsFirst}`);
    }
  });

  it('labels a test recovered once its latest attempt passed in every environment', () => {
    const verdict = only(matrix('FFFFFFPPPP', 'FFFFFFFPPP', true));
    assert.deepEqual([verdict.label, verdict.reason], ['stable', 'recovered']);
  });

  it('does not count interleaved branches as flips', () => {
    // A PR branch where the test fails, run between main runs where it passes.
    const observations: Observation[] = [];
    for (let i = 0; i < 8; i++) {
      observations.push(observation({ status: 'passed', branch: 'main' }, 2 * i));
      observations.push(observation({ status: 'failed', branch: '42/merge' }, 2 * i + 1));
    }
    const verdict = only(observations);
    assert.equal(verdict.flips, 0);
    assert.notEqual(verdict.label, 'flaky');
  });

  it('reports counts, rates and the Wilson interval', () => {
    const verdict = only(history('PPFPPFPPPFPFPPFP'));
    assert.equal(verdict.runs, 16);
    assert.equal(verdict.failures, 5);
    assert.equal(verdict.skipped, 0);
    assert.equal(verdict.flips, 10);
    assert.equal(verdict.transitions, 15);
    assert.equal(verdict.failureRate, 5 / 16);
    assert.equal(verdict.flipRate, 10 / 15);
    assert.ok(verdict.failureInterval.lower > 0.1 && verdict.failureInterval.upper < 0.6);
    assert.ok(verdict.flipInterval.lower >= DEFAULT_DETECT_OPTIONS.minFlipRate);
    assert.equal(verdict.firstSeen, '2026-12-01T00:00:00.000Z');
    assert.equal(verdict.lastSeen, '2026-12-01T00:15:00.000Z');
  });

  it('counts in-job retries as attempts and flips', () => {
    const verdict = only([observation({ status: 'passed', reruns: 2 }, 0)]);
    assert.deepEqual([verdict.runs, verdict.failures, verdict.flips, verdict.transitions], [3, 2, 1, 2]);
  });

  it('orders attempts by start time, not input order', () => {
    const verdict = only(history('PPPPPPPPPPPPFFFF').reverse());
    assert.equal(verdict.label, 'broken');
    assert.equal(verdict.flips, 1);
  });

  it('keeps tests and repositories apart and sorts the verdicts', () => {
    const verdicts = detectFlaky([
      ...history('PPPPPPPPPPPP', { id: 'ffffffffffffffff' }),
      ...history('FFFFFFFFFFFF', { id: '0000000000000000' }),
      ...history('PFPFPFPFPFPF', { id: '0000000000000000', repo: 'acme/api' }, 100),
    ]);
    assert.deepEqual(
      verdicts.map((v) => [v.repo, v.test.id, v.label]),
      [
        ['acme/api', '0000000000000000', 'flaky'],
        ['acme/app', '0000000000000000', 'broken'],
        ['acme/app', 'ffffffffffffffff', 'stable'],
      ],
    );
  });

  it('describes the test from its latest result', () => {
    const observations = history('PPPPPPPPPPPP');
    const last = observations.at(-1) as Observation;
    observations[observations.length - 1] = { ...last, result: { ...last.result, name: 'renamed', file: 'test/math.test.ts' } };
    const verdict = only(observations);
    assert.deepEqual(verdict.test, { id: '0123456789abcdef', suite: 'math', name: 'renamed', file: 'test/math.test.ts' });
  });

  it('lists at most MAX_MIXED_SHAS mixed SHAs, latest first', () => {
    const observations: Observation[] = [];
    for (let i = 0; i < MAX_MIXED_SHAS + 5; i++) {
      const sha = i.toString(16).padStart(40, '0');
      observations.push(observation({ status: 'failed', sha }, 2 * i), observation({ status: 'passed', sha }, 2 * i + 1));
    }
    const verdict = only(observations);
    assert.equal(verdict.mixedShaCount, MAX_MIXED_SHAS + 5);
    assert.equal(verdict.mixedShas.length, MAX_MIXED_SHAS);
    assert.equal(verdict.mixedShas[0], (MAX_MIXED_SHAS + 4).toString(16).padStart(40, '0'));
  });

  it('applies custom thresholds', () => {
    const observations = history(`${'P'.repeat(20)}F`);
    assert.equal(only(observations).label, 'stable');
    assert.equal(only(observations, { minFailureRate: 0.001 }).label, 'broken');
    assert.equal(only(history('PPFPPFPP'), { minRuns: 8, minFlipRate: 0.05 }).label, 'flaky');
    assert.equal(only(history('PPFPPFPP')).label, 'insufficient-data');
  });

  it('returns nothing for no observations', () => {
    assert.deepEqual(detectFlaky([]), []);
  });

  it('rejects invalid options as programmer errors', () => {
    const bad = [{ minRuns: 0 }, { minRuns: 1.5 }, { minFlipRate: 0 }, { minFlipRate: 1.1 }, { minFailureRate: -0.1 }, { minFailureRate: Number.NaN }, { confidence: 1 }];
    for (const options of bad) assert.throws(() => detectFlaky([], options), RangeError, JSON.stringify(options));
  });

  it('ignores a negative or fractional rerun count', () => {
    const verdict = only([observation({ status: 'passed', reruns: -2 }, 0), observation({ status: 'passed', reruns: 0.5 }, 1)]);
    assert.deepEqual([verdict.runs, verdict.failures], [2, 0]);
  });

  it('handles a long history in one pass', () => {
    const pattern = 'PPPPPPPPPF'.repeat(20_000);
    const started = performance.now();
    const verdict = only(history(pattern));
    assert.equal(verdict.runs, 200_000);
    assert.equal(verdict.label, 'flaky');
    assert.ok(performance.now() - started < 5_000);
  });
});
