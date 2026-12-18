import type { Observation, RunMeta } from '../model.ts';
import type { FlakeReason, TestVerdict } from './detect.ts';

/**
 * Longest job duration accepted, in milliseconds: 5 days, GitHub's limit for one job on a
 * self-hosted runner. A longer duration is treated as unknown rather than trusted.
 */
export const MAX_JOB_DURATION_MS = 5 * 24 * 60 * 60 * 1000;

const MS_PER_MINUTE = 60_000;

/** Options for {@link rankFlaky}. */
export interface RankOptions {
  /**
   * Wall time of the job attempt that `meta` describes, in milliseconds (for example from the
   * job timings GitHub's API reports), or `undefined` when it is not known. When given, it
   * replaces the default estimate for every job, so an `undefined` makes that job untimed.
   * It is called once per job attempt. Without it, a job's duration is estimated as the sum of
   * `durationMs` over every result the observations hold for that job attempt.
   */
  readonly jobDurationMs?: (meta: RunMeta) => number | undefined;
}

/** One flaky test with its impact and the CI time its failures wasted. */
export interface RankedTest {
  readonly repo: string;
  readonly test: TestVerdict['test'];
  /** Why the detector called the test flaky: `same-sha` or `flip-rate`. */
  readonly reason: FlakeReason;
  /** The detector's attempts (passed or failed, in-job retries included, skips left out). */
  readonly runs: number;
  /** The detector's failed attempts. */
  readonly failures: number;
  /** Wilson lower bound of the failure rate, from the detector. */
  readonly failureRateLower: number;
  /** Median duration of the jobs that ran the test (passed or failed) and have a known duration. */
  readonly jobDurationMs: number;
  /** Job attempts that ran the test (skips aside) and have a known duration. */
  readonly timedJobs: number;
  /** Job attempts that ran the test (skips aside) with no known duration. */
  readonly untimedJobs: number;
  /** `failureRateLower × runs × jobDurationMs`, in minutes; the ranking key. Not rounded. */
  readonly impactMinutes: number;
  /**
   * Job attempts in which the test failed or errored and did not pass. A pass in the same job
   * attempt (an in-job retry written as its own test case) means the job did not fail on it.
   */
  readonly failedJobs: number;
  /** Of those, the ones with no known duration, left out of {@link wastedMinutes}. */
  readonly untimedFailedJobs: number;
  /** Sum of the known durations of the failed jobs, in minutes. Not rounded. */
  readonly wastedMinutes: number;
}

/** A flaky test that cannot be ranked because none of the jobs that ran it has a known duration. */
export interface UnrankedTest {
  readonly repo: string;
  readonly test: TestVerdict['test'];
  readonly reason: FlakeReason;
  readonly runs: number;
  readonly failures: number;
  readonly failedJobs: number;
}

/** The output of {@link rankFlaky}. */
export interface FlakeRanking {
  /** Flaky tests by impact, highest first; ties by repository, then test id. */
  readonly ranked: readonly RankedTest[];
  /** Flaky tests with no timed job, by repository, then test id. */
  readonly unranked: readonly UnrankedTest[];
  /**
   * Distinct job attempts in which at least one flaky test failed without passing. A job where
   * two flaky tests failed is counted once, so this can be lower than the sum over tests.
   */
  readonly failedJobs: number;
  /** Of those, the ones with no known duration, left out of {@link wastedMinutes}. */
  readonly untimedFailedJobs: number;
  /** Sum of the known durations of those distinct jobs, in minutes. Not rounded. */
  readonly wastedMinutes: number;
}

/**
 * A job attempt's outcome for one test: whether any of its results there passed. A job that
 * ran the test (skips aside) without a pass is one where the test failed.
 */
type TestJobs = Map<string, { readonly meta: RunMeta; passed: boolean }>;

/** Identifies one job attempt. JSON keeps names containing any separator apart. */
function jobKey(meta: RunMeta): string {
  return JSON.stringify([meta.repo, meta.workflow, meta.job, meta.os, meta.runId, meta.attempt]);
}

function testKey(repo: string, id: string): string {
  return JSON.stringify([repo, id]);
}

/** A duration we trust: finite, positive and at most {@link MAX_JOB_DURATION_MS}. */
function validDuration(value: unknown): number | undefined {
  return typeof value === 'number' && value > 0 && value <= MAX_JOB_DURATION_MS ? value : undefined;
}

/** Ascending sum, so the result does not depend on the order observations arrived in. */
function sum(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b).reduce((total, value) => total + value, 0);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function compareIds(a: { repo: string; test: { id: string } }, b: { repo: string; test: { id: string } }): number {
  if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1;
  return a.test.id < b.test.id ? -1 : a.test.id > b.test.id ? 1 : 0;
}

/** Keys the flaky verdicts; throws on a repeated test or an impossible failure bound. */
function flakyVerdicts(verdicts: readonly TestVerdict[]): Map<string, TestVerdict> {
  const flaky = new Map<string, TestVerdict>();
  verdicts.forEach((verdict, i) => {
    if (verdict.label !== 'flaky') return;
    const key = testKey(verdict.repo, verdict.test.id);
    if (flaky.has(key)) throw new RangeError(`verdicts[${i}] repeats an earlier flaky test`);
    const lower = verdict.failureInterval.lower;
    if (!(lower >= 0 && lower <= 1) || !Number.isSafeInteger(verdict.runs) || verdict.runs < 0) {
      throw new RangeError(`verdicts[${i}] needs a failure lower bound in [0, 1] and a non-negative integer run count`);
    }
    flaky.set(key, verdict);
  });
  return flaky;
}

/** Sums test time per job attempt and collects, per flaky test, the jobs that ran it. */
function scan(observations: readonly Observation[], flaky: ReadonlyMap<string, TestVerdict>) {
  const testTimesMs = new Map<string, number[]>();
  const jobsByTest = new Map<string, TestJobs>();
  for (const { meta, result } of observations) {
    const job = jobKey(meta);
    let times = testTimesMs.get(job);
    if (!times) testTimesMs.set(job, (times = []));
    if (Number.isFinite(result.durationMs) && result.durationMs > 0) times.push(result.durationMs);
    const test = testKey(meta.repo, result.id);
    if (result.status === 'skipped' || !flaky.has(test)) continue;
    let jobs = jobsByTest.get(test);
    if (!jobs) jobsByTest.set(test, (jobs = new Map()));
    // A pass anywhere in the job attempt is an in-job retry that passed (gotestsum
    // --rerun-fails writes each attempt as its own test case), so the job did not fail on it.
    const passed = result.status === 'passed';
    const entry = jobs.get(job);
    if (entry) entry.passed ||= passed;
    else jobs.set(job, { meta, passed });
  }
  return { testTimesMs, jobsByTest };
}

/**
 * Ranks the tests that `detectFlaky` labelled flaky by impact and estimates the CI
 * minutes their failures wasted. Pass the verdicts and the observations they came from.
 *
 * - Impact is `failureRateLower × runs × jobDurationMs`: the detector's Wilson lower bound of
 *   the failure rate (not the observed rate, so a test seen failing once in two runs is not
 *   taken at face value), its attempt count, and the median duration of the jobs that ran the
 *   test. The median keeps one hung job from dominating.
 * - Wasted time assumes every job attempt in which a flaky test failed produced no signal and
 *   has to be run again, so it costs that attempt's own duration. Each failure of a test
 *   labelled flaky counts, as the detector cannot tell a flaky failure from a real one.
 *   Retries inside a job (Surefire's `rerunFailures`, or a failed and a passed result of the
 *   test in one job attempt, as gotestsum `--rerun-fails` writes them) cost only the test's
 *   own time, not a job rerun, so they add to impact through `runs` but not to wasted time.
 * - Durations come from `options.jobDurationMs`, or else are estimated per job attempt as
 *   the sum of its results' `durationMs`, which leaves out setup time and overcounts tests
 *   that ran in parallel. A duration that is not finite, not positive or above
 *   {@link MAX_JOB_DURATION_MS} counts as unknown. Unknown durations are left out of medians
 *   and sums and counted in `untimedJobs` and `untimedFailedJobs`; a test with no timed job
 *   at all goes to `unranked`.
 *
 * A job attempt is keyed by repository, workflow, job, runner OS, run id and attempt; matrix
 * dimensions that `RunMeta` does not record share one key. Tests that are not flaky are
 * ignored. The output does not depend on the order of either input. Throws a `RangeError`
 * when a flaky test appears twice in `verdicts` or a verdict's counts are impossible, and a
 * `TypeError` when `jobDurationMs` is not a function.
 */
export function rankFlaky(verdicts: readonly TestVerdict[], observations: readonly Observation[], options: RankOptions = {}): FlakeRanking {
  const { jobDurationMs } = options;
  if (jobDurationMs !== undefined && typeof jobDurationMs !== 'function') throw new TypeError('jobDurationMs must be a function');
  const flaky = flakyVerdicts(verdicts);
  const { testTimesMs, jobsByTest } = scan(observations, flaky);
  const durations = new Map<string, number | undefined>();
  const durationOf = (key: string, meta: RunMeta): number | undefined => {
    if (!durations.has(key)) durations.set(key, validDuration(jobDurationMs ? jobDurationMs(meta) : sum(testTimesMs.get(key) ?? [])));
    return durations.get(key);
  };

  const ranked: RankedTest[] = [];
  const unranked: UnrankedTest[] = [];
  const allFailedJobs = new Map<string, number | undefined>();
  for (const [key, verdict] of flaky) {
    const timed: number[] = [];
    const wasted: number[] = [];
    let failedJobs = 0;
    let untimedFailedJobs = 0;
    const jobs: TestJobs = jobsByTest.get(key) ?? new Map();
    for (const [job, { meta, passed }] of jobs) {
      const ms = durationOf(job, meta);
      if (ms !== undefined) timed.push(ms);
      if (passed) continue;
      failedJobs += 1;
      allFailedJobs.set(job, ms);
      if (ms === undefined) untimedFailedJobs += 1;
      else wasted.push(ms);
    }
    const { repo, test, reason, runs, failures } = verdict;
    if (timed.length === 0) {
      unranked.push({ repo, test, reason, runs, failures, failedJobs });
      continue;
    }
    const jobMs = median(timed);
    const lower = verdict.failureInterval.lower;
    ranked.push({
      repo, test, reason, runs, failures,
      failureRateLower: lower,
      jobDurationMs: jobMs,
      timedJobs: timed.length,
      untimedJobs: jobs.size - timed.length,
      impactMinutes: (lower * runs * jobMs) / MS_PER_MINUTE,
      failedJobs,
      untimedFailedJobs,
      wastedMinutes: sum(wasted) / MS_PER_MINUTE,
    });
  }

  const known = [...allFailedJobs.values()].filter((ms): ms is number => ms !== undefined);
  return {
    ranked: ranked.sort((a, b) => b.impactMinutes - a.impactMinutes || compareIds(a, b)),
    unranked: unranked.sort(compareIds),
    failedJobs: allFailedJobs.size,
    untimedFailedJobs: allFailedJobs.size - known.length,
    wastedMinutes: sum(known) / MS_PER_MINUTE,
  };
}
