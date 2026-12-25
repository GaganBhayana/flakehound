import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestResult } from '../junit/normalise.ts';
import type { RunMeta } from '../model.ts';
import type { ResultStore } from './types.ts';

/** Builds run metadata for contract tests. */
export function meta(overrides: Partial<RunMeta> = {}): RunMeta {
  return {
    repo: 'octo/app',
    workflow: 'ci',
    job: 'test',
    runId: 1,
    attempt: 1,
    sha: 'a'.repeat(40),
    branch: 'main',
    os: 'linux',
    startedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/** Builds a test result for contract tests. */
export function result(id: string, overrides: Partial<TestResult> = {}): TestResult {
  return { id, suite: 'suite', name: `test ${id}`, status: 'passed', durationMs: 5, ...overrides };
}

/**
 * The behaviour every {@link ResultStore} must have. `makeStore` returns a new, empty store
 * for each test.
 */
export function resultStoreContract(name: string, makeStore: () => Promise<ResultStore>): void {
  test(`${name}: append stores results and a re-upload of the same attempt is a no-op`, async () => {
    const store = await makeStore();
    assert.deepEqual(await store.append(meta(), [result('a'), result('b')]), { stored: true, results: 2 });
    assert.deepEqual(await store.append(meta({ startedAt: '2026-12-01T11:00:00.000Z' }), [result('c')]), { stored: false, results: 0 });
    assert.deepEqual(await store.append(meta({ attempt: 2 }), [result('a', { status: 'failed' })]), { stored: true, results: 1 });
    assert.deepEqual(await store.append(meta({ job: 'lint' }), []), { stored: true, results: 0 });
    const all = await store.history({ repo: 'octo/app', window: { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' } });
    assert.deepEqual(all.map((o) => [o.meta.attempt, o.result.id, o.result.status]), [[1, 'a', 'passed'], [1, 'b', 'passed'], [2, 'a', 'failed']]);
  });

  test(`${name}: results round-trip with optional fields kept or left out`, async () => {
    const store = await makeStore();
    const full = result('f', { classname: 'C', file: 'x.test.ts', status: 'failed', message: 'boom', stack: 'at x', output: 'log', rerunFailures: 2, durationMs: 0 });
    const bare = result('g');
    await store.append(meta({ sha: 'B'.repeat(40).toLowerCase() }), [full, bare]);
    const got = await store.history({ repo: 'octo/app', window: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' } });
    assert.deepEqual(got, [{ meta: meta({ sha: 'b'.repeat(40) }), result: full }, { meta: meta({ sha: 'b'.repeat(40) }), result: bare }]);
  });

  test(`${name}: history is a half-open window, oldest first, optionally for some tests`, async () => {
    const store = await makeStore();
    await store.append(meta({ runId: 3, startedAt: '2026-12-03T00:00:00.000Z' }), [result('a'), result('b')]);
    await store.append(meta({ runId: 1, startedAt: '2026-12-01T00:00:00.000Z' }), [result('a')]);
    await store.append(meta({ runId: 2, startedAt: '2026-12-02T00:00:00.000Z' }), [result('a'), result('b')]);
    const window = { from: '2026-12-01T00:00:00Z', to: '2026-12-03T00:00:00Z' };
    const runs = await store.history({ repo: 'octo/app', window });
    assert.deepEqual(runs.map((o) => [o.meta.runId, o.result.id]), [[1, 'a'], [2, 'a'], [2, 'b']]);
    const onlyB = await store.history({ repo: 'octo/app', window: { ...window, to: '2026-12-04T00:00:00Z' }, testIds: ['b'] });
    assert.deepEqual(onlyB.map((o) => o.meta.runId), [2, 3]);
    assert.deepEqual(await store.history({ repo: 'octo/app', window, testIds: [] }), []);
    assert.deepEqual(await store.history({ repo: 'octo/app', window: { from: '2026-12-05T00:00:00Z', to: '2026-12-06T00:00:00Z' } }), []);
    await assert.rejects(store.history({ repo: 'octo/app', window: { from: 'yesterday', to: '2026-12-06T00:00:00Z' } }), RangeError);
  });

  test(`${name}: repositories are kept apart and tests are listed per commit`, async () => {
    const store = await makeStore();
    const sha = 'c'.repeat(40);
    for (let i = 0; i < 20; i++) {
      await store.append(meta({ repo: `org${i}/app`, sha }), [result(`t${i}`), result('shared')]);
    }
    await store.append(meta({ repo: 'org0/app', runId: 9, sha: 'd'.repeat(40) }), [result('other')]);
    await store.append(meta({ repo: 'org0/app', runId: 10, sha }), [result('t0'), result('later')]);
    assert.deepEqual(await store.testsOnSha({ repo: 'org0/app', sha: sha.toUpperCase() }), ['later', 'shared', 't0']);
    assert.deepEqual(await store.testsOnSha({ repo: 'org5/app', sha }), ['shared', 't5']);
    assert.deepEqual(await store.testsOnSha({ repo: 'nobody/app', sha }), []);
    const window = { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
    const org7 = await store.history({ repo: 'org7/app', window });
    assert.deepEqual(org7.map((o) => o.result.id), ['t7', 'shared']);
    assert.ok(org7.every((o) => o.meta.repo === 'org7/app'));
  });
}
