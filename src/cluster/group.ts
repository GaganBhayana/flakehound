import type { TestResult } from '../junit/normalise.ts';
import type { Observation, RunMeta } from '../model.ts';
import { failureSignature, type FailureSignature, type SignatureOptions } from './signature.ts';

/** The job that produced one failure: its run metadata without the repository. */
export type FailureSample = Omit<RunMeta, 'repo'>;

/** Failures of one test that share a signature: one failure mode. */
export interface FailureCluster extends FailureSignature {
  /** Failed or errored results with this signature. A test failing twice in one job counts twice. */
  readonly count: number;
  /** Start time of the earliest job with this failure (UTC ISO 8601). */
  readonly firstSeen: string;
  /** Start time of the latest job with this failure (UTC ISO 8601); the first sample's, when there are samples. */
  readonly lastSeen: string;
  /** Up to `maxSamples` distinct jobs with this failure, latest first. */
  readonly samples: readonly FailureSample[];
}

/** The failure modes of one test in one repository. */
export interface TestFailures {
  readonly repo: string;
  readonly test: Pick<TestResult, 'id' | 'suite' | 'name' | 'classname' | 'file'>;
  /**
   * Failed or errored results of the test, the sum of the cluster counts. In-job retries
   * recorded only as `rerunFailures` are not counted, so this can be lower than
   * `TestVerdict.failures` from `detectFlaky`.
   */
  readonly failures: number;
  /** Most frequent first; ties go to the most recently seen, then to the lower signature key. */
  readonly clusters: readonly FailureCluster[];
}

/** Options for {@link groupFailures}: how many samples to keep, plus the signature options. */
export interface GroupOptions extends SignatureOptions {
  /** Most samples kept per cluster. A whole number, 0 or more. */
  readonly maxSamples?: number;
}

/** Samples kept per cluster when `maxSamples` is not given. */
export const DEFAULT_MAX_SAMPLES = 5;

/** A cluster while failures are read latest first. */
interface Group {
  readonly signature: FailureSignature;
  count: number;
  readonly lastSeen: string;
  firstSeen: string;
  readonly samples: FailureSample[];
  readonly sampleKeys: Set<string>;
}

/** A test while failures are read latest first. */
interface TestGroup {
  readonly repo: string;
  readonly result: TestResult;
  failures: number;
  readonly groups: Map<string, Group>;
}

/** Compares strings by UTF-16 code units, the same on every machine and locale. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders jobs latest first: by start time, run id and attempt, all descending, then by
 * workflow, job, runner OS, commit, branch and repository ascending. Only equal metadata
 * compares equal, so the order never depends on the input order.
 */
function latestFirst(a: RunMeta, b: RunMeta): number {
  return (
    compareText(b.startedAt, a.startedAt) ||
    b.runId - a.runId ||
    b.attempt - a.attempt ||
    compareText(a.workflow, b.workflow) ||
    compareText(a.job, b.job) ||
    compareText(a.os, b.os) ||
    compareText(a.sha, b.sha) ||
    compareText(a.branch, b.branch) ||
    compareText(a.repo, b.repo)
  );
}

function sampleOf(meta: RunMeta): FailureSample {
  const { runId, attempt, workflow, job, os, sha, branch, startedAt } = meta;
  return { runId, attempt, workflow, job, os, sha, branch, startedAt };
}

function addFailure(group: Group, meta: RunMeta, maxSamples: number): void {
  group.count += 1;
  group.firstSeen = meta.startedAt;
  if (group.samples.length >= maxSamples) return;
  const sample = sampleOf(meta);
  // JSON.stringify keeps names containing any separator apart.
  const key = JSON.stringify(Object.values(sample));
  if (group.sampleKeys.has(key)) return;
  group.sampleKeys.add(key);
  group.samples.push(sample);
}

function byFrequency(a: FailureCluster, b: FailureCluster): number {
  return b.count - a.count || compareText(b.lastSeen, a.lastSeen) || compareText(a.key, b.key);
}

function toTestFailures(test: TestGroup): TestFailures {
  const { result } = test;
  const clusters = [...test.groups.values()].map(
    ({ signature, count, firstSeen, lastSeen, samples }): FailureCluster => ({ ...signature, count, firstSeen, lastSeen, samples }),
  );
  return {
    repo: test.repo,
    test: {
      id: result.id,
      suite: result.suite,
      name: result.name,
      ...(result.classname === undefined ? {} : { classname: result.classname }),
      ...(result.file === undefined ? {} : { file: result.file }),
    },
    failures: test.failures,
    clusters: clusters.sort(byFrequency),
  };
}

/**
 * Groups the failed and errored results in `observations` by repository, test id and
 * {@link failureSignature}, so each test lists its failure modes with a count, the first and
 * last time each was seen and a few sample jobs. Passed and skipped results are ignored, and
 * so are in-job retries recorded only as `rerunFailures`, which carry no failure text.
 * Tests without failures are left out. Start times are compared as text, so they must be
 * normalised UTC ISO 8601, as `parseRunMeta` makes them.
 *
 * The output does not depend on the input order: tests are sorted by repository, then id;
 * clusters as described on {@link TestFailures.clusters}; samples latest first, ties broken
 * by run id, attempt and the other metadata. Throws a `RangeError` for an invalid
 * `maxSamples`, `maxFrames` or `rootDir`.
 */
export function groupFailures(observations: readonly Observation[], options: GroupOptions = {}): TestFailures[] {
  const { maxSamples = DEFAULT_MAX_SAMPLES, ...signatureOptions } = options;
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 0) {
    throw new RangeError(`maxSamples must be a whole number, 0 or more, got ${String(maxSamples)}`);
  }
  failureSignature({}, signatureOptions); // checks the signature options even when nothing failed

  const failures = observations.filter(({ result }) => result.status === 'failed' || result.status === 'error');
  failures.sort((a, b) => latestFirst(a.meta, b.meta));
  const tests = new Map<string, TestGroup>();
  for (const { meta, result } of failures) {
    const testKey = `${meta.repo}\u0000${result.id}`;
    let test = tests.get(testKey);
    if (!test) {
      test = { repo: meta.repo, result, failures: 0, groups: new Map() };
      tests.set(testKey, test);
    }
    test.failures += 1;
    const signature = failureSignature(result, signatureOptions);
    let group = test.groups.get(signature.key);
    if (!group) {
      group = { signature, count: 0, lastSeen: meta.startedAt, firstSeen: meta.startedAt, samples: [], sampleKeys: new Set() };
      test.groups.set(signature.key, group);
    }
    addFailure(group, meta, maxSamples);
  }
  return [...tests.values()].map(toTestFailures).sort((a, b) => compareText(a.repo, b.repo) || compareText(a.test.id, b.test.id));
}
