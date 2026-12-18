import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TestResult, TestStatus } from '../junit/normalise.ts';
import type { Observation, RunMeta } from '../model.ts';
import { DEFAULT_MAX_SAMPLES, groupFailures, type FailureCluster, type GroupOptions, type TestFailures } from './group.ts';
import { failureSignature } from './signature.ts';

const TEST_ID = '0123456789abcdef';

/** One job's result, `n` minutes after the start of the history. */
interface Step {
  readonly status?: TestStatus;
  readonly message?: string;
  readonly stack?: string;
  readonly id?: string;
  readonly name?: string;
  readonly repo?: string;
  readonly runId?: number;
  readonly attempt?: number;
  readonly job?: string;
  readonly os?: RunMeta['os'];
  readonly reruns?: number;
}

function observation(step: Step, n: number): Observation {
  const meta: RunMeta = {
    repo: step.repo ?? 'acme/app',
    workflow: 'ci',
    job: step.job ?? 'test',
    runId: step.runId ?? 1000 + n,
    attempt: step.attempt ?? 1,
    sha: n.toString(16).padStart(40, '0'),
    branch: 'main',
    os: step.os ?? 'linux',
    startedAt: new Date(Date.UTC(2026, 11, 1) + n * 60_000).toISOString(),
  };
  const result: TestResult = {
    id: step.id ?? TEST_ID,
    suite: 'db',
    classname: 'client',
    name: step.name ?? 'connects',
    file: 'src/db/client.test.ts',
    status: step.status ?? 'failed',
    durationMs: 12,
    ...(step.message === undefined ? {} : { message: step.message }),
    ...(step.stack === undefined ? {} : { stack: step.stack }),
    ...(step.reruns === undefined ? {} : { rerunFailures: step.reruns }),
  };
  return { meta, result };
}

const at = (n: number): string => new Date(Date.UTC(2026, 11, 1) + n * 60_000).toISOString();

/** Three ways the same test fails, each worded differently from run to run. */
const refused = (n: number): Step => ({
  message: `Error: connect ECONNREFUSED 127.0.0.1:${50_000 + n}`,
  stack: [
    `Error: connect ECONNREFUSED 127.0.0.1:${50_000 + n}`,
    '    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)',
    `    at Client.connect (/home/runner/work/app/app/src/db/client.ts:${40 + n}:11)`,
  ].join('\n'),
});
const timeout = (n: number): Step => ({
  message: `Exceeded timeout of ${5000 + n} ms for a test.`,
  stack: `Error: Exceeded timeout of ${5000 + n} ms for a test.\n    at Object.<anonymous> (src/db/client.test.ts:${10 + n}:3)`,
});
const mismatch = (n: number): Step => ({
  message: `expect(received).toBe(expected)\n\nExpected: ${n}\nReceived: ${n + 1}`,
  stack: `Error: expect(received).toBe(expected)\n    at Object.<anonymous> (src/db/client.test.ts:${20 + n}:18)`,
});

/** Refused at minutes 0, 3, 5 and 8; timeout at 1 and 6; mismatch at 4. Passes and a skip in between. */
function threeModes(): Observation[] {
  return [
    observation(refused(0), 0),
    observation(timeout(1), 1),
    observation({ status: 'passed' }, 2),
    observation(refused(3), 3),
    observation(mismatch(4), 4),
    observation(refused(5), 5),
    observation({ ...timeout(6), status: 'error' }, 6),
    observation({ status: 'skipped', message: 'flaky' }, 7),
    observation(refused(8), 8),
  ];
}

function only(observations: readonly Observation[], options: GroupOptions = {}): TestFailures {
  const tests = groupFailures(observations, options);
  assert.equal(tests.length, 1);
  return tests[0] as TestFailures;
}

const summary = (cluster: FailureCluster) => [cluster.message, cluster.count, cluster.firstSeen, cluster.lastSeen];

/**
 * Deterministic Fisher–Yates shuffle driven by mulberry32, a 32-bit generator that mixes its
 * output so nearby seeds give unrelated orders. `Math.imul` keeps every product exact.
 */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy;
}

describe('groupFailures', () => {
  it('returns nothing for no observations', () => {
    assert.deepEqual(groupFailures([]), []);
  });

  it('returns nothing when no result failed', () => {
    const observations = [
      observation({ status: 'passed' }, 0),
      observation({ status: 'skipped', message: 'not on CI' }, 1),
      // A pass after failed in-job retries: the retries carry no text to cluster.
      observation({ status: 'passed', reruns: 2 }, 2),
    ];
    assert.deepEqual(groupFailures(observations), []);
  });

  it('makes one cluster from a single failure', () => {
    const failure = observation(refused(0), 0);
    const test = only([failure]);
    const { repo, ...sample } = failure.meta;
    assert.equal(repo, test.repo);
    assert.deepEqual(test.test, { id: TEST_ID, suite: 'db', classname: 'client', name: 'connects', file: 'src/db/client.test.ts' });
    assert.equal(test.failures, 1);
    assert.deepEqual(test.clusters, [
      { ...failureSignature(failure.result), count: 1, firstSeen: at(0), lastSeen: at(0), samples: [sample] },
    ]);
    assert.equal(test.clusters[0]?.message, 'Error: connect ECONNREFUSED <ip>:<port>');
    assert.deepEqual(test.clusters[0]?.frames, ['src/db/client.ts in Client.connect']);
  });

  it('separates three failure modes of one test, most frequent first', () => {
    const test = only(threeModes());
    assert.equal(test.failures, 7);
    assert.deepEqual(test.clusters.map(summary), [
      ['Error: connect ECONNREFUSED <ip>:<port>', 4, at(0), at(8)],
      ['Exceeded timeout of <n> ms for a test.', 2, at(1), at(6)],
      ['expect(received).toBe(expected) Expected: <n> Received: <n>', 1, at(4), at(4)],
    ]);
    assert.equal(new Set(test.clusters.map((c) => c.key)).size, 3);
    assert.deepEqual(
      test.clusters.map((c) => c.samples.map((s) => s.runId)),
      [[1008, 1005, 1003, 1000], [1006, 1001], [1004]],
    );
    for (const cluster of test.clusters) assert.equal(cluster.samples[0]?.startedAt, cluster.lastSeen);
  });

  it('shuffles into every order (the helper behind the next test)', () => {
    const orders = new Set(Array.from({ length: 200 }, (_, seed) => shuffled([0, 1, 2, 3], seed).join('')));
    assert.equal(orders.size, 24);
  });

  it('gives the same output for any input order', () => {
    const observations = [
      ...threeModes(),
      observation({ ...refused(9), id: 'fedcba9876543210', name: 'reconnects' }, 9),
      observation({ ...timeout(9), repo: 'acme/api' }, 9),
      // Two jobs of one run that started at the same time.
      observation({ ...mismatch(10), runId: 77, job: 'unit' }, 10),
      observation({ ...mismatch(11), runId: 77, job: 'e2e', os: 'windows' }, 10),
    ].map((o, i) => (i < 11 ? o : { ...o, meta: { ...o.meta, startedAt: at(10), sha: 'c'.repeat(40) } }));
    const expected = groupFailures(observations);
    assert.deepEqual(groupFailures(observations.toReversed()), expected);
    for (let seed = 1; seed <= 50; seed++) assert.deepEqual(groupFailures(shuffled(observations, seed)), expected, `seed ${seed}`);
  });

  it('keeps one signature on two tests and two repositories apart, and sorts the tests', () => {
    const tests = groupFailures([
      observation({ ...refused(0), id: 'ffffffffffffffff' }, 0),
      observation({ ...refused(1), id: '0000000000000000' }, 1),
      observation({ ...refused(2), id: '0000000000000000' }, 2),
      observation({ ...refused(3), id: 'ffffffffffffffff', repo: 'acme/api' }, 3),
    ]);
    assert.deepEqual(
      tests.map((t) => [t.repo, t.test.id, t.failures, t.clusters.length]),
      [
        ['acme/api', 'ffffffffffffffff', 1, 1],
        ['acme/app', '0000000000000000', 2, 1],
        ['acme/app', 'ffffffffffffffff', 1, 1],
      ],
    );
    assert.equal(new Set(tests.map((t) => t.clusters[0]?.key)).size, 1);
  });

  it('breaks count ties by the latest sighting, then by signature key', () => {
    const later = only([observation(timeout(0), 0), observation(refused(1), 1)]);
    assert.deepEqual(later.clusters.map((c) => c.message), ['Error: connect ECONNREFUSED <ip>:<port>', 'Exceeded timeout of <n> ms for a test.']);
    const sameTime = [observation(timeout(0), 0), observation({ ...refused(0), job: 'other' }, 0)];
    const keys = only(sameTime).clusters.map((c) => c.key);
    assert.deepEqual(keys, keys.toSorted());
    assert.deepEqual(only(sameTime.toReversed()).clusters.map((c) => c.key), keys);
  });

  it('orders samples by start time, run id, attempt, then job', () => {
    const observations = [
      observation({ ...refused(0), runId: 5, attempt: 1 }, 0),
      observation({ ...refused(0), runId: 5, attempt: 2 }, 0),
      observation({ ...refused(0), runId: 6, job: 'b' }, 0),
      observation({ ...refused(0), runId: 6, job: 'a' }, 0),
      observation({ ...refused(0), runId: 4 }, 1),
    ];
    const samples = only(observations).clusters[0]?.samples.map((s) => `${s.runId}.${s.attempt}.${s.job}`);
    assert.deepEqual(samples, ['4.1.test', '6.1.a', '6.1.b', '5.2.test', '5.1.test']);
  });

  it('counts every failure but samples each job once, up to maxSamples', () => {
    // A test repeated in one job (retries written as separate cases) fails twice there.
    const twice = [observation(refused(0), 0), observation(refused(0), 0)];
    const cluster = only(twice).clusters[0];
    assert.equal(cluster?.count, 2);
    assert.equal(cluster?.samples.length, 1);

    const many = Array.from({ length: 9 }, (_, n) => observation(refused(n), n));
    assert.deepEqual(only(many).clusters[0]?.samples.map((s) => s.runId), [1008, 1007, 1006, 1005, 1004].slice(0, DEFAULT_MAX_SAMPLES));
    assert.deepEqual(only(many, { maxSamples: 2 }).clusters[0]?.samples.map((s) => s.runId), [1008, 1007]);
    // The cap is on distinct jobs kept, not on failures read: the newest job twice still leaves room for the next.
    const newestTwice = only([...many, observation(refused(8), 8)], { maxSamples: 2 }).clusters[0];
    assert.deepEqual([newestTwice?.count, newestTwice?.samples.map((s) => s.runId)], [10, [1008, 1007]]);
    const none = only(many, { maxSamples: 0 }).clusters[0];
    assert.deepEqual([none?.count, none?.firstSeen, none?.samples], [9, at(0), []]);
  });

  it('passes the signature options on', () => {
    const ownRoot = (n: number) =>
      observation({ message: 'boom', stack: `Error: boom\n    at run (/srv/ci/app/src/job.ts:${n}:1)\n    at main (/srv/ci/app/src/main.ts:1:1)` }, n);
    assert.deepEqual(only([ownRoot(1)], { rootDir: '/srv/ci/app' }).clusters[0]?.frames, ['src/job.ts in run', 'src/main.ts in main']);
    assert.deepEqual(only([ownRoot(1)], { rootDir: '/srv/ci/app', maxFrames: 1 }).clusters[0]?.frames, ['src/job.ts in run']);
    // Without frames, the same message thrown from two places is one failure mode.
    const twoPlaces = [observation(timeout(0), 0), observation({ ...timeout(0), stack: 'Error\n    at helper (src/db/helper.ts:3:3)' }, 1)];
    assert.equal(only(twoPlaces).clusters.length, 2);
    assert.equal(only(twoPlaces, { maxFrames: 0 }).clusters.length, 1);
  });

  it('keeps Unicode names and messages and failures with no text', () => {
    const test = only([
      observation({ name: 'grüßt 👋 Ünïcode', message: 'Erwartet „ja“, erhalten „nein“' }, 0),
      observation({ name: 'grüßt 👋 Ünïcode', message: 'Erwartet „ja“, erhalten „nein“' }, 1),
      observation({ name: 'grüßt 👋 Ünïcode' }, 2),
    ]);
    assert.equal(test.test.name, 'grüßt 👋 Ünïcode');
    assert.deepEqual(test.clusters.map((c) => [c.message, c.count]), [['Erwartet „ja“, erhalten „nein“', 2], ['', 1]]);
  });

  it('rejects invalid options, even with nothing to group', () => {
    for (const maxSamples of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => groupFailures([], { maxSamples }), RangeError, String(maxSamples));
    }
    assert.throws(() => groupFailures([], { maxFrames: -1 }), RangeError);
    assert.throws(() => groupFailures([], { rootDir: 'relative/dir' }), RangeError);
  });
});
