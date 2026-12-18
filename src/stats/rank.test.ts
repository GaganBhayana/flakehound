import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TestStatus } from '../junit/normalise.ts';
import type { Observation, RunMeta } from '../model.ts';
import { detectFlaky, type TestVerdict } from './detect.ts';
import { MAX_JOB_DURATION_MS, rankFlaky, type FlakeRanking, type RankedTest, type RankOptions } from './rank.ts';

const MINUTE = 60_000;

/** One test result in job attempt `runId`/`attempt`; each run is its own commit unless `sha` says otherwise. */
interface Step {
  readonly id: string;
  readonly status: TestStatus;
  readonly runId: number;
  readonly attempt?: number;
  readonly os?: RunMeta['os'];
  readonly repo?: string;
  readonly durationMs?: number;
  readonly reruns?: number;
}

function observation(step: Step): Observation {
  const attempt = step.attempt ?? 1;
  return {
    meta: {
      repo: step.repo ?? 'acme/app',
      workflow: 'ci',
      job: 'test',
      runId: step.runId,
      attempt,
      sha: step.runId.toString(16).padStart(40, '0'),
      branch: 'main',
      os: step.os ?? 'linux',
      startedAt: new Date(Date.UTC(2026, 11, 1) + (step.runId * 10 + attempt) * MINUTE).toISOString(),
    },
    result: {
      id: step.id,
      suite: 'suite',
      name: `name ${step.id}`,
      status: step.status,
      durationMs: step.durationMs ?? 1000,
      ...(step.reruns === undefined ? {} : { rerunFailures: step.reruns }),
    },
  };
}

/**
 * Runs from a pattern per test: one character per run (P passed, F failed, S skipped, - absent).
 * A run where any test failed gets a passing attempt 2 with the same results otherwise passed,
 * as a developer pressing "Re-run failed jobs" would.
 */
function runs(patterns: Record<string, string>, base: Partial<Step> = {}): Observation[] {
  const statuses: Record<string, TestStatus> = { P: 'passed', F: 'failed', S: 'skipped' };
  const length = Math.max(...Object.values(patterns).map((p) => p.length));
  const observations: Observation[] = [];
  for (let i = 0; i < length; i++) {
    const runId = 100 + i;
    const cells = Object.entries(patterns).filter(([, p]) => p[i] !== undefined && p[i] !== '-');
    for (const [id, p] of cells) observations.push(observation({ ...base, id, runId, status: statuses[p[i] as string] as TestStatus }));
    if (cells.some(([, p]) => p[i] === 'F')) {
      for (const [id, p] of cells) observations.push(observation({ ...base, id, runId, attempt: 2, status: p[i] === 'S' ? 'skipped' : 'passed' }));
    }
  }
  return observations;
}

/** Job durations by run id and attempt, for `jobDurationMs`. */
function byRun(table: Record<string, number | undefined>): (meta: RunMeta) => number | undefined {
  return (meta) => table[`${meta.runId}.${meta.attempt}`];
}

function rank(observations: readonly Observation[], options: RankOptions = {}): FlakeRanking {
  return rankFlaky(detectFlaky(observations), observations, options);
}

function find(ranking: FlakeRanking, id: string): RankedTest {
  const found = ranking.ranked.find((r) => r.test.id === id);
  assert.ok(found, `${id} is ranked`);
  return found;
}

describe('rankFlaky', () => {
  // A small synthetic history: 12 runs of one job, each test result taking 1 s by default.
  const history = runs({
    often: 'PFPFPFPFPFPF', // flaky: fails every other run
    rarely: 'PPPPPFPPPPPP', // flaky: one failure, retried green
    stable: 'PPPPPPPPPPPP',
    skipped: 'SSSSSSSSSSSS',
  });

  it('ranks flaky tests by impact and ignores the rest', () => {
    const ranking = rank(history);
    assert.deepEqual(ranking.ranked.map((r) => r.test.id), ['often', 'rarely']);
    assert.deepEqual(ranking.unranked, []);
  });

  it('computes impact from the Wilson lower bound, runs and the median job duration', () => {
    const verdicts = detectFlaky(history);
    const often = verdicts.find((v) => v.test.id === 'often') as TestVerdict;
    const ranked = find(rankFlaky(verdicts, history), 'often');
    // Each job holds three timed results of 1 s (the skipped one also reports 1 s): 4 s.
    assert.equal(ranked.jobDurationMs, 4000);
    assert.equal(ranked.failureRateLower, often.failureInterval.lower);
    assert.equal(ranked.runs, 18); // 12 first attempts and 6 green reruns
    assert.equal(ranked.failures, 6);
    assert.equal(ranked.impactMinutes, (often.failureInterval.lower * 18 * 4000) / MINUTE);
    assert.deepEqual([ranked.timedJobs, ranked.untimedJobs], [18, 0]);
    assert.equal(ranked.reason, 'same-sha');
  });

  it('charges each failed job attempt its own duration as wasted time', () => {
    const table: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      table[`${100 + i}.1`] = (i + 1) * MINUTE; // run 100 takes 1 min, run 111 takes 12 min
      table[`${100 + i}.2`] = 30 * MINUTE;
    }
    const ranking = rank(history, { jobDurationMs: byRun(table) });
    const often = find(ranking, 'often');
    // Failed in runs 101, 103, ..., 111: 2 + 4 + 6 + 8 + 10 + 12 minutes.
    assert.equal(often.failedJobs, 6);
    assert.equal(often.wastedMinutes, 42);
    const rarely = find(ranking, 'rarely');
    assert.equal(rarely.failedJobs, 1);
    assert.equal(rarely.wastedMinutes, 6); // run 105
    // Both failed in run 105, which is counted once in the total.
    assert.equal(ranking.failedJobs, 6);
    assert.equal(ranking.wastedMinutes, 42);
    assert.equal(ranking.untimedFailedJobs, 0);
  });

  it('uses the median so one hung job does not dominate', () => {
    const table: Record<string, number> = { '100.1': 5 * MINUTE, '101.1': 5 * MINUTE, '101.2': 6 * MINUTE, '102.1': 360 * MINUTE };
    const observations = runs({ t: 'PFP' });
    const ranked = find(rank(observations, { jobDurationMs: byRun(table) }), 't');
    assert.equal(ranked.jobDurationMs, 5.5 * MINUTE); // even count: mean of 5 and 6
    assert.equal(ranked.wastedMinutes, 5);
  });

  it('counts a failed job once when the test fails twice in it', () => {
    const observations = [
      observation({ id: 't', runId: 1, status: 'failed' }),
      observation({ id: 't', runId: 1, status: 'error' }),
      observation({ id: 't', runId: 1, attempt: 2, status: 'passed' }),
    ];
    const ranked = find(rank(observations), 't');
    assert.equal(ranked.failedJobs, 1);
    assert.equal(ranked.timedJobs, 2);
    assert.equal(ranked.wastedMinutes, 2000 / MINUTE); // both results of attempt 1 add to its time
  });

  it('charges no wasted time when the test passed on a retry inside the same job', () => {
    // gotestsum --rerun-fails writes the failed attempt and the passing rerun as two test cases.
    const history = [
      ...runs({ t: 'PPPPPPPPPP' }),
      observation({ id: 't', runId: 200, status: 'failed' }),
      observation({ id: 't', runId: 200, status: 'passed' }),
    ];
    for (const observations of [history, history.toReversed()]) {
      const ranked = find(rank(observations), 't');
      assert.equal(ranked.reason, 'same-sha');
      assert.equal(ranked.runs, 12);
      assert.ok(ranked.impactMinutes > 0);
      assert.deepEqual([ranked.failedJobs, ranked.untimedFailedJobs, ranked.wastedMinutes], [0, 0, 0]);
      assert.equal(ranked.timedJobs, 11);
    }
  });

  it('adds in-job retries to impact but not to wasted time', () => {
    const observations = [observation({ id: 't', runId: 1, status: 'passed', reruns: 2 })];
    const ranked = find(rank(observations), 't');
    assert.equal(ranked.runs, 3);
    assert.ok(ranked.impactMinutes > 0);
    assert.deepEqual([ranked.failedJobs, ranked.wastedMinutes], [0, 0]);
  });

  it('keeps jobs on different runner OSes and repositories apart', () => {
    const observations = [
      ...runs({ t: 'PF' }, { os: 'linux' }),
      ...runs({ t: 'FP' }, { os: 'windows', durationMs: 3000 }),
      ...runs({ t: 'FP' }, { repo: 'acme/other', durationMs: 2000 }),
    ];
    const ranking = rank(observations);
    assert.deepEqual(ranking.ranked.map((r) => [r.repo, r.failedJobs, r.wastedMinutes * MINUTE]), [
      ['acme/app', 2, 4000],
      ['acme/other', 1, 2000],
    ]);
    assert.equal(ranking.failedJobs, 3);
  });

  it('treats invalid durations as unknown and says so', () => {
    const bad = [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, MAX_JOB_DURATION_MS + 1, undefined, '60000' as unknown as number];
    for (const value of bad) {
      const table = { '100.1': 2 * MINUTE, '101.1': value, '101.2': 4 * MINUTE };
      const ranked = find(rank(runs({ t: 'PF' }), { jobDurationMs: byRun(table) }), 't');
      assert.deepEqual([ranked.timedJobs, ranked.untimedJobs, ranked.jobDurationMs], [2, 1, 3 * MINUTE], String(value));
      assert.deepEqual([ranked.failedJobs, ranked.untimedFailedJobs, ranked.wastedMinutes], [1, 1, 0], String(value));
    }
  });

  it('accepts a duration of exactly the maximum', () => {
    const ranked = find(rank(runs({ t: 'F' }), { jobDurationMs: () => MAX_JOB_DURATION_MS }), 't');
    assert.equal(ranked.wastedMinutes, MAX_JOB_DURATION_MS / MINUTE);
  });

  it('ignores invalid test durations in the default estimate', () => {
    const observations = [
      observation({ id: 't', runId: 1, status: 'failed', durationMs: 4000 }),
      observation({ id: 'u', runId: 1, status: 'passed', durationMs: Number.NaN }),
      observation({ id: 'v', runId: 1, status: 'passed', durationMs: -50 }),
      observation({ id: 'w', runId: 1, status: 'passed', durationMs: Number.POSITIVE_INFINITY }),
      observation({ id: 't', runId: 1, attempt: 2, status: 'passed', durationMs: 4000 }),
    ];
    assert.equal(find(rank(observations), 't').jobDurationMs, 4000);
  });

  it('lists flaky tests with no timed job as unranked', () => {
    const observations = [...runs({ a: 'PF', b: 'FP' })];
    const ranking = rank(observations, { jobDurationMs: () => undefined });
    assert.deepEqual(ranking.ranked, []);
    assert.deepEqual(ranking.unranked.map((u) => [u.test.id, u.reason, u.failedJobs]), [['a', 'same-sha', 1], ['b', 'same-sha', 1]]);
    assert.deepEqual([ranking.failedJobs, ranking.untimedFailedJobs, ranking.wastedMinutes], [2, 2, 0]);
  });

  it('counts an errored result as a failed job', () => {
    const observations = [observation({ id: 't', runId: 1, status: 'error' }), observation({ id: 't', runId: 1, attempt: 2, status: 'passed' })];
    const ranked = find(rank(observations, { jobDurationMs: byRun({ '1.1': 3 * MINUTE, '1.2': 4 * MINUTE }) }), 't');
    assert.deepEqual([ranked.failedJobs, ranked.wastedMinutes], [1, 3]);
  });

  it('leaves jobs where the flaky test was skipped out of its job counts and median', () => {
    const table = { '100.1': 2 * MINUTE, '101.1': 4 * MINUTE, '101.2': 4 * MINUTE, '102.1': 60 * MINUTE, '103.1': undefined };
    const ranked = find(rank(runs({ t: 'PFSS' }), { jobDurationMs: byRun(table) }), 't');
    assert.deepEqual([ranked.timedJobs, ranked.untimedJobs, ranked.jobDurationMs], [3, 0, 4 * MINUTE]);
    assert.deepEqual([ranked.failedJobs, ranked.wastedMinutes], [1, 4]);
  });

  it('asks for each job attempt duration once', () => {
    const calls: string[] = [];
    rank(history, { jobDurationMs: (meta) => (calls.push(`${meta.runId}.${meta.attempt}`), MINUTE) });
    assert.equal(calls.length, 18); // 12 first attempts and 6 reruns, shared by both flaky tests
    assert.equal(new Set(calls).size, calls.length);
  });

  it('lists a flaky verdict without matching observations as unranked', () => {
    const verdicts = detectFlaky(runs({ t: 'PF' }));
    const ranking = rankFlaky(verdicts, []);
    assert.deepEqual(ranking.unranked.map((u) => [u.test.id, u.failedJobs]), [['t', 0]]);
  });

  it('breaks impact ties by repository, then test id, whatever the input order', () => {
    const observations = [
      ...runs({ b: 'PF', a: 'PF', ['__proto__']: 'PF' }),
      // One test per job, three times as long, so its jobs take as long as the others.
      ...runs({ a: 'PF' }, { repo: 'acme/aaa', durationMs: 3000 }),
    ];
    const expected = [['acme/aaa', 'a'], ['acme/app', '__proto__'], ['acme/app', 'a'], ['acme/app', 'b']];
    const forward = rank(observations);
    assert.deepEqual(forward.ranked.map((r) => [r.repo, r.test.id]), expected);
    const verdicts = detectFlaky(observations).reverse();
    assert.deepEqual(rankFlaky(verdicts, [...observations].reverse()), forward);
  });

  it('gives an empty ranking for an empty history', () => {
    assert.deepEqual(rankFlaky([], []), { ranked: [], unranked: [], failedJobs: 0, untimedFailedJobs: 0, wastedMinutes: 0 });
    assert.deepEqual(rank(runs({ t: 'PPPP' })).ranked, []);
  });

  it('throws for a repeated flaky test, impossible counts or a bad option', () => {
    const observations = runs({ t: 'PF' });
    const [verdict] = detectFlaky(observations) as [TestVerdict];
    assert.throws(() => rankFlaky([verdict, verdict], observations), /verdicts\[1\] repeats/);
    for (const lower of [Number.NaN, -0.1, 1.5]) {
      assert.throws(() => rankFlaky([{ ...verdict, failureInterval: { lower, upper: 1 } }], observations), RangeError);
    }
    assert.throws(() => rankFlaky([{ ...verdict, runs: -1 }], observations), RangeError);
    assert.throws(() => rankFlaky([verdict], observations, { jobDurationMs: 5 as unknown as () => number }), TypeError);
  });
});
