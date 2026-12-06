/** A two-sided interval for a proportion, both ends within [0, 1]. */
export interface Interval {
  readonly lower: number;
  readonly upper: number;
}

/** Confidence used when none is given. */
export const DEFAULT_CONFIDENCE = 0.95;

// Coefficients of Acklam's rational approximation to the standard normal quantile
// (relative error under 1.2e-9), from P. J. Acklam, "An algorithm for computing the
// inverse normal cumulative distribution function".
const A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
const B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
const C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const D = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
const P_LOW = 0.02425;

/** Evaluates a polynomial with coefficients from the highest power down (Horner's rule). */
function poly(coefficients: readonly number[], x: number): number {
  return coefficients.reduce((sum, c) => sum * x + c, 0);
}

/**
 * The standard normal quantile: the `z` with `P(Z <= z) = p`.
 * Throws a `RangeError` unless `0 < p < 1`.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`p must be between 0 and 1 exclusive, got ${p}`);
  if (p < P_LOW) {
    const q = Math.sqrt(-2 * Math.log(p));
    return poly(C, q) / (poly(D, q) * q + 1);
  }
  if (p > 1 - P_LOW) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (poly(A, r) * q) / (poly(B, r) * r + 1);
}

/**
 * The two-sided critical value for a confidence level, for example 1.96 for 0.95.
 * Throws a `RangeError` unless `0 < confidence < 1`.
 */
export function zForConfidence(confidence: number): number {
  if (!(confidence > 0 && confidence < 1)) {
    throw new RangeError(`confidence must be between 0 and 1 exclusive, got ${confidence}`);
  }
  // From the lower tail: going through 1 - α/2 would round away the low bits of α near 1.
  return -normalQuantile((1 - confidence) / 2);
}

/**
 * The Wilson score interval for `failures` out of `runs` at the given confidence
 * (default 95%). Unlike the plain `p ± z·se` interval it stays inside [0, 1] and
 * is still useful at 0 or `runs` failures and for small samples, which is why the
 * flaky detector uses its lower bound.
 *
 * With no runs there is no evidence, so the interval is [0, 1]. Zero failures give a
 * lower bound of exactly 0 and all failures an upper bound of exactly 1.
 * Throws a `RangeError` when the counts are not non-negative integers with
 * `failures <= runs`, or the confidence is not strictly between 0 and 1.
 */
export function wilsonInterval(failures: number, runs: number, confidence: number = DEFAULT_CONFIDENCE): Interval {
  if (!Number.isSafeInteger(runs) || runs < 0) throw new RangeError(`runs must be a non-negative integer, got ${runs}`);
  if (!Number.isSafeInteger(failures) || failures < 0 || failures > runs) {
    throw new RangeError(`failures must be an integer from 0 to runs (${runs}), got ${failures}`);
  }
  const z = zForConfidence(confidence);
  if (runs === 0) return { lower: 0, upper: 1 };

  const p = failures / runs;
  const z2 = z * z;
  const denominator = 1 + z2 / runs;
  const centre = (p + z2 / (2 * runs)) / denominator;
  const half = (z / denominator) * Math.sqrt((p * (1 - p)) / runs + z2 / (4 * runs * runs));
  return {
    lower: failures === 0 ? 0 : Math.max(0, centre - half),
    upper: failures === runs ? 1 : Math.min(1, centre + half),
  };
}
