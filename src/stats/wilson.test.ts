import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIDENCE, normalQuantile, wilsonInterval, zForConfidence } from './wilson.ts';

function close(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} expected ${expected} ± ${tolerance}, got ${actual}`);
}

describe('zForConfidence', () => {
  it('matches standard normal critical values', () => {
    const known: [number, number][] = [
      [0.5, 0.6744897502],
      [0.8, 1.2815515655],
      [0.9, 1.6448536270],
      [0.95, 1.9599639845],
      [0.99, 2.5758293035],
      [0.999, 3.2905267315],
    ];
    for (const [confidence, z] of known) close(zForConfidence(confidence), z, 1e-6, String(confidence));
  });

  it('keeps its precision for confidence close to 1', () => {
    // References from Python's statistics.NormalDist (AS241) at the exact tail (1 - confidence) / 2
    // of these doubles; going through 1 - α/2 gave 7.1304946 and 8.0414.
    close(zForConfidence(1 - 1e-12), 7.1305098929, 1e-6);
    close(zForConfidence(1 - 1e-15), 8.0269570180, 1e-6);
  });

  it('rejects confidence outside (0, 1)', () => {
    for (const confidence of [0, 1, -0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => zForConfidence(confidence), RangeError, String(confidence));
    }
  });
});

describe('normalQuantile', () => {
  it('is 0 at the median and odd around it, including both tails', () => {
    assert.equal(normalQuantile(0.5), 0);
    for (const p of [1e-6, 0.001, 0.02, 0.1, 0.3]) close(normalQuantile(p), -normalQuantile(1 - p), 1e-6, String(p));
    close(normalQuantile(0.01), -2.3263478740, 1e-6);
    close(normalQuantile(1e-10), -6.3613409025, 1e-5);
  });

  it('rejects p outside (0, 1)', () => {
    for (const p of [0, 1, Number.NaN]) assert.throws(() => normalQuantile(p), RangeError);
  });
});

describe('wilsonInterval', () => {
  it('matches published values', () => {
    const known: [number, number, number, number, number][] = [
      // failures, runs, confidence, lower, upper
      [5, 100, 0.95, 0.0215, 0.1118],
      [50, 100, 0.95, 0.4038, 0.5962],
      [0, 10, 0.95, 0, 0.2775],
      [10, 10, 0.95, 0.7225, 1],
      [1, 2, 0.95, 0.0945, 0.9055],
      [5, 100, 0.99, 0.0168, 0.1392],
      [3, 20, 0.9, 0.0616, 0.3218],
    ];
    for (const [failures, runs, confidence, lower, upper] of known) {
      const interval = wilsonInterval(failures, runs, confidence);
      const label = `${failures}/${runs} at ${confidence}`;
      close(interval.lower, lower, 5e-5, label);
      close(interval.upper, upper, 5e-5, label);
    }
  });

  it('uses 95% confidence by default', () => {
    assert.equal(DEFAULT_CONFIDENCE, 0.95);
    assert.deepEqual(wilsonInterval(5, 100), wilsonInterval(5, 100, 0.95));
  });

  it('returns [0, 1] when there are no runs', () => {
    assert.deepEqual(wilsonInterval(0, 0), { lower: 0, upper: 1 });
    assert.deepEqual(wilsonInterval(0, 0, 0.5), { lower: 0, upper: 1 });
  });

  it('pins the lower bound to 0 with no failures and the upper bound to 1 with all failures', () => {
    for (const runs of [1, 3, 1000, 1_000_000]) {
      const none = wilsonInterval(0, runs);
      const all = wilsonInterval(runs, runs);
      assert.equal(none.lower, 0);
      assert.ok(none.upper > 0 && none.upper < 1);
      assert.equal(all.upper, 1);
      assert.ok(all.lower > 0 && all.lower < 1);
      close(none.upper, 1 - all.lower, 1e-12, String(runs));
    }
  });

  it('is symmetric between failures and passes', () => {
    for (const [failures, runs] of [[1, 7], [3, 20], [40, 50], [123, 4567]] as const) {
      const a = wilsonInterval(failures, runs);
      const b = wilsonInterval(runs - failures, runs);
      close(a.lower, 1 - b.upper, 1e-12);
      close(a.upper, 1 - b.lower, 1e-12);
    }
  });

  it('contains the observed proportion and narrows as runs grow', () => {
    let width = Number.POSITIVE_INFINITY;
    for (const runs of [10, 100, 1000, 10_000, 1_000_000_000]) {
      const { lower, upper } = wilsonInterval(runs / 10, runs);
      assert.ok(lower <= 0.1 && 0.1 <= upper, String(runs));
      assert.ok(upper - lower < width, String(runs));
      width = upper - lower;
    }
    close(width, 0, 1e-4);
  });

  it('widens as confidence rises', () => {
    const narrow = wilsonInterval(5, 100, 0.8);
    const wide = wilsonInterval(5, 100, 0.999);
    assert.ok(wide.lower < narrow.lower && wide.upper > narrow.upper);
  });

  it('rejects counts that are not integers with failures <= runs', () => {
    const bad: [number, number][] = [
      [-1, 10],
      [11, 10],
      [1.5, 10],
      [1, 10.5],
      [0, -1],
      [Number.NaN, 10],
      [1, Number.POSITIVE_INFINITY],
      [1, 2 ** 60],
    ];
    for (const [failures, runs] of bad) assert.throws(() => wilsonInterval(failures, runs), RangeError, `${failures}/${runs}`);
  });

  it('rejects a confidence outside (0, 1) even with no runs', () => {
    assert.throws(() => wilsonInterval(0, 0, 1), RangeError);
    assert.throws(() => wilsonInterval(5, 100, 0), RangeError);
  });
});
