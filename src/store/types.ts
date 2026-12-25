import type { TestResult } from '../junit/normalise.ts';
import type { Observation, RunMeta } from '../model.ts';

/**
 * Identifies one upload: one job's attempt of a workflow run on one runner OS. Re-uploading
 * the same key is a no-op. Matrix legs that share a job id and an OS also share a key, so only
 * the first of them is kept; give such legs different job ids until the payload carries the
 * matrix values.
 */
export interface UploadKey {
  readonly repo: string;
  readonly runId: number;
  readonly attempt: number;
  readonly job: string;
  readonly os: RunMeta['os'];
}

/** Outcome of {@link ResultStore.append}. */
export interface AppendResult {
  /** False when the upload key was already stored, in which case nothing was written. */
  readonly stored: boolean;
  /** Number of results written. */
  readonly results: number;
}

/** A half-open time window `[from, to)` over each run's `startedAt`, as ISO 8601 UTC times. */
export interface TimeWindow {
  readonly from: string;
  readonly to: string;
}

/** Query for {@link ResultStore.history}. */
export interface HistoryQuery {
  readonly repo: string;
  readonly window: TimeWindow;
  /** Only these tests (by `TestResult.id`); all tests when omitted. */
  readonly testIds?: readonly string[];
}

/** Query for {@link ResultStore.testsOnSha}. */
export interface ShaQuery {
  readonly repo: string;
  readonly sha: string;
}

/**
 * Where observations live. Every method is scoped to one repository, so repositories never
 * see each other's data.
 */
export interface ResultStore {
  /** Stores one upload's results with their run metadata, once per {@link UploadKey}. */
  append(meta: RunMeta, results: readonly TestResult[]): Promise<AppendResult>;
  /** Observations in the window, oldest run first, then in upload order. */
  history(query: HistoryQuery): Promise<Observation[]>;
  /** Ids of the tests seen in any run on the commit, sorted. */
  testsOnSha(query: ShaQuery): Promise<string[]>;
}

/** The {@link UploadKey} of a run, as one string. */
export function uploadKeyOf(meta: RunMeta): string {
  return JSON.stringify([meta.repo, meta.runId, meta.attempt, meta.job, meta.os]);
}

/** Throws a `RangeError` unless both ends are valid times and `from` is not after `to`. */
export function checkWindow(window: TimeWindow): { from: number; to: number } {
  const from = Date.parse(window.from);
  const to = Date.parse(window.to);
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) throw new RangeError('window must be two ISO 8601 times with from <= to');
  return { from, to };
}
