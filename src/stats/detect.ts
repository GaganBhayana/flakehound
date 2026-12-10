import type { Observation } from '../model.ts';
import { DEFAULT_CONFIDENCE, type Interval, wilsonInterval } from './wilson.ts';

/** What the detector concluded about one test. */
export type FlakeLabel = 'stable' | 'flaky' | 'broken' | 'insufficient-data';

/**
 * Why a test got its label:
 * - `same-sha`: it passed and failed on one commit in one environment (flaky);
 * - `flip-rate`: it switches between pass and fail significantly often (flaky);
 * - `failing`: it fails significantly often, did not flip much and its latest attempt in at least one
 *   environment failed (broken);
 * - `no-failures`: it never failed (stable);
 * - `rare-failures`: its failures are too few to be significant (stable);
 * - `recovered`: it failed often enough but its latest attempt in every environment passed (stable);
 * - `too-few-runs`: fewer than `minRuns` attempts that were not skipped.
 */
export type FlakeReason = 'same-sha' | 'flip-rate' | 'failing' | 'no-failures' | 'rare-failures' | 'recovered' | 'too-few-runs';

/** Thresholds for {@link detectFlaky}. */
export interface DetectOptions {
  /** Fewest attempts (passed or failed, skips left out) before rates are judged. Same-SHA evidence needs none. */
  readonly minRuns?: number;
  /** Flaky when the Wilson lower bound of flips per transition reaches this. In (0, 1]. */
  readonly minFlipRate?: number;
  /** Broken when the Wilson lower bound of the failure rate reaches this (and the test did not flip much). In (0, 1]. */
  readonly minFailureRate?: number;
  /** Confidence for both Wilson intervals, strictly between 0 and 1. */
  readonly confidence?: number;
}

/** The defaults behind {@link DetectOptions}. */
export const DEFAULT_DETECT_OPTIONS: Required<DetectOptions> = {
  minRuns: 10,
  minFlipRate: 0.1,
  minFailureRate: 0.01,
  confidence: DEFAULT_CONFIDENCE,
};

/** Most commits listed in {@link TestVerdict.mixedShas}. */
export const MAX_MIXED_SHAS = 10;

/** The detector's finding for one test in one repository. */
export interface TestVerdict {
  readonly repo: string;
  /** The test as its latest result describes it. */
  readonly test: { readonly id: string; readonly suite: string; readonly name: string; readonly classname?: string; readonly file?: string };
  readonly label: FlakeLabel;
  readonly reason: FlakeReason;
  /** Attempts that passed or failed, counting in-job retries; skips are left out. */
  readonly runs: number;
  /** Attempts that failed or errored. */
  readonly failures: number;
  /** Results that were skipped. */
  readonly skipped: number;
  /** Pass↔fail changes between consecutive attempts on the same branch and environment. */
  readonly flips: number;
  /** Pairs of consecutive attempts on the same branch and environment. */
  readonly transitions: number;
  /** `failures / runs`, 0 with no runs. */
  readonly failureRate: number;
  /** `flips / transitions`, 0 with no transitions. */
  readonly flipRate: number;
  readonly failureInterval: Interval;
  readonly flipInterval: Interval;
  /** Number of commits where the test both passed and failed in one environment. */
  readonly mixedShaCount: number;
  /** Up to {@link MAX_MIXED_SHAS} of those commits, latest first. */
  readonly mixedShas: readonly string[];
  /** Start time of the first and latest job that ran the test (UTC ISO 8601). */
  readonly firstSeen: string;
  readonly lastSeen: string;
}

/** Running totals for one test while observations are read in time order. */
interface Tally {
  repo: string;
  latest: Observation;
  firstSeen: string;
  runs: number;
  failures: number;
  skipped: number;
  flips: number;
  transitions: number;
  /** Last outcome per branch and environment: true when it failed. */
  readonly sequences: Map<string, boolean>;
  /** Last outcome per environment on any branch: true when it failed. */
  readonly latestByEnvironment: Map<string, boolean>;
  /** Outcomes per commit and environment: bit 1 passed, bit 2 failed. */
  readonly shas: Map<string, { sha: string; seen: number; order: number }>;
}

function checkRate(name: string, value: number): void {
  if (!(value > 0 && value <= 1)) throw new RangeError(`${name} must be in (0, 1], got ${value}`);
}

function resolveOptions(options: DetectOptions): Required<DetectOptions> {
  const resolved = { ...DEFAULT_DETECT_OPTIONS, ...options };
  if (!Number.isSafeInteger(resolved.minRuns) || resolved.minRuns < 1) {
    throw new RangeError(`minRuns must be a positive integer, got ${resolved.minRuns}`);
  }
  checkRate('minFlipRate', resolved.minFlipRate);
  checkRate('minFailureRate', resolved.minFailureRate);
  if (!(resolved.confidence > 0 && resolved.confidence < 1)) {
    throw new RangeError(`confidence must be between 0 and 1 exclusive, got ${resolved.confidence}`);
  }
  return resolved;
}

/** Orders observations by job start, then run and attempt, keeping input order for ties. */
function byTime(a: Observation, b: Observation): number {
  const t = a.meta.startedAt < b.meta.startedAt ? -1 : a.meta.startedAt > b.meta.startedAt ? 1 : 0;
  return t || a.meta.runId - b.meta.runId || a.meta.attempt - b.meta.attempt;
}

/** Adds `count` attempts with one outcome to a branch/environment sequence. */
function addAttempts(tally: Tally, sequence: string, failed: boolean, count: number): void {
  const previous = tally.sequences.get(sequence);
  if (previous !== undefined) {
    tally.transitions += 1;
    if (previous !== failed) tally.flips += 1;
  }
  tally.transitions += count - 1;
  tally.sequences.set(sequence, failed);
  tally.runs += count;
  if (failed) tally.failures += count;
}

function record(tallies: Map<string, Tally>, observation: Observation, order: number): void {
  const { meta, result } = observation;
  const key = `${meta.repo}\u0000${result.id}`;
  let tally = tallies.get(key);
  if (!tally) {
    tally = { repo: meta.repo, latest: observation, firstSeen: meta.startedAt, runs: 0, failures: 0, skipped: 0, flips: 0, transitions: 0, sequences: new Map(), latestByEnvironment: new Map(), shas: new Map() };
    tallies.set(key, tally);
  }
  tally.latest = observation;
  if (result.status === 'skipped') {
    tally.skipped += 1;
    return;
  }
  // JSON.stringify keeps names containing any separator apart.
  const environment = JSON.stringify([meta.workflow, meta.job, meta.os]);
  const sequence = `${meta.branch}\u0000${environment}`;
  const failed = result.status !== 'passed';
  const reruns = Number.isSafeInteger(result.rerunFailures) && (result.rerunFailures as number) > 0 ? (result.rerunFailures as number) : 0;
  let seen = failed ? 2 : 1;
  if (reruns > 0) {
    addAttempts(tally, sequence, true, reruns);
    seen |= 2;
  }
  addAttempts(tally, sequence, failed, 1);
  tally.latestByEnvironment.set(environment, failed);

  const shaKey = `${meta.sha}\u0000${environment}`;
  const entry = tally.shas.get(shaKey);
  if (entry) {
    entry.seen |= seen;
    entry.order = order;
  } else {
    tally.shas.set(shaKey, { sha: meta.sha, seen, order });
  }
}

/** Commits with both a pass and a failure in one environment, latest first, each listed once. */
function mixedShas(tally: Tally): string[] {
  const latest = new Map<string, number>();
  for (const { sha, seen, order } of tally.shas.values()) {
    if (seen === 3) latest.set(sha, Math.max(order, latest.get(sha) ?? -1));
  }
  return [...latest].sort((a, b) => b[1] - a[1]).map(([sha]) => sha);
}

function classify(tally: Tally, mixed: number, failureLower: number, flipLower: number, options: Required<DetectOptions>): [FlakeLabel, FlakeReason] {
  if (mixed > 0) return ['flaky', 'same-sha'];
  if (tally.runs < options.minRuns) return ['insufficient-data', 'too-few-runs'];
  if (tally.failures === 0) return ['stable', 'no-failures'];
  if (flipLower >= options.minFlipRate) return ['flaky', 'flip-rate'];
  if (failureLower < options.minFailureRate) return ['stable', 'rare-failures'];
  // Per environment, so the order in which a run's matrix jobs started does not decide the label.
  const stillFailing = [...tally.latestByEnvironment.values()].some(Boolean);
  return stillFailing ? ['broken', 'failing'] : ['stable', 'recovered'];
}

function verdict(tally: Tally, options: Required<DetectOptions>): TestVerdict {
  const { result, meta } = tally.latest;
  const mixed = mixedShas(tally);
  const failureInterval = wilsonInterval(tally.failures, tally.runs, options.confidence);
  const flipInterval = wilsonInterval(tally.flips, tally.transitions, options.confidence);
  const [label, reason] = classify(tally, mixed.length, failureInterval.lower, flipInterval.lower, options);
  return {
    repo: tally.repo,
    test: {
      id: result.id,
      suite: result.suite,
      name: result.name,
      ...(result.classname === undefined ? {} : { classname: result.classname }),
      ...(result.file === undefined ? {} : { file: result.file }),
    },
    label,
    reason,
    runs: tally.runs,
    failures: tally.failures,
    skipped: tally.skipped,
    flips: tally.flips,
    transitions: tally.transitions,
    failureRate: tally.runs === 0 ? 0 : tally.failures / tally.runs,
    flipRate: tally.transitions === 0 ? 0 : tally.flips / tally.transitions,
    failureInterval,
    flipInterval,
    mixedShaCount: mixed.length,
    mixedShas: mixed.slice(0, MAX_MIXED_SHAS),
    firstSeen: tally.firstSeen,
    lastSeen: meta.startedAt,
  };
}

/**
 * Labels every test in `observations` as `stable`, `flaky`, `broken` or `insufficient-data`.
 *
 * A test that passed and failed on the same commit in the same workflow, job and runner OS
 * (a rerun, or a retry inside the job as Surefire records it) is flaky whatever the sample
 * size. Otherwise, with at least `minRuns` attempts, it is flaky when the Wilson lower bound
 * of its flip rate reaches `minFlipRate`, and broken when the Wilson lower bound of its
 * failure rate reaches `minFailureRate` and its latest attempt in at least one workflow, job
 * and runner OS failed, so a test fixed on Linux but still failing on Windows stays broken
 * whichever matrix job started last. Flips are counted between consecutive attempts on one
 * branch and environment, so a failing PR branch run
 * between passing `main` runs, or a test that only fails on Windows, is not called flaky.
 * Matrix dimensions that `RunMeta` does not record (such as a Node version) share one
 * environment. Skipped results are counted but not judged.
 *
 * Tests are keyed by repository and test id. The result is sorted by repository, then id.
 * Throws a `RangeError` for invalid options.
 */
export function detectFlaky(observations: readonly Observation[], options: DetectOptions = {}): TestVerdict[] {
  const resolved = resolveOptions(options);
  const tallies = new Map<string, Tally>();
  [...observations].sort(byTime).forEach((observation, order) => record(tallies, observation, order));
  return [...tallies.values()]
    .map((tally) => verdict(tally, resolved))
    .sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.test.id < b.test.id ? -1 : a.test.id > b.test.id ? 1 : 0));
}
