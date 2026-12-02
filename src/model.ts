import type { TestResult } from './junit/normalise.ts';

/** Runner operating systems, as GitHub's `RUNNER_OS` reports them, lower-cased. */
export const RUNNER_OSES = ['linux', 'macos', 'windows'] as const;
/** One of {@link RUNNER_OSES}. */
export type RunnerOs = (typeof RUNNER_OSES)[number];

/** Where and when one CI job ran. Every test result from that job shares it. */
export interface RunMeta {
  /** `owner/name`. */
  readonly repo: string;
  /** Workflow name (`GITHUB_WORKFLOW`). */
  readonly workflow: string;
  /** Job id (`GITHUB_JOB`). */
  readonly job: string;
  /** `GITHUB_RUN_ID`. */
  readonly runId: number;
  /** `GITHUB_RUN_ATTEMPT`, starting at 1. A rerun keeps `runId` and raises `attempt`. */
  readonly attempt: number;
  /** Commit under test, lower-case hex (40 for SHA-1, 64 for SHA-256). */
  readonly sha: string;
  /** Branch or ref name (`GITHUB_REF_NAME`), for example `main` or `123/merge`. */
  readonly branch: string;
  readonly os: RunnerOs;
  /** Job start time, normalised to UTC ISO 8601 (`2026-12-02T04:10:00.000Z`). */
  readonly startedAt: string;
}

/** One test result in the context of the run that produced it: the detector's input. */
export interface Observation {
  readonly meta: RunMeta;
  readonly result: TestResult;
}

/** One JUnit XML file sent by the upload Action. */
export interface UploadReport {
  /** Path of the report in the workspace, for messages only. */
  readonly name: string;
  readonly xml: string;
}

/** What the upload Action sends after a job: its metadata and its JUnit reports. */
export interface UploadPayload {
  readonly meta: RunMeta;
  readonly reports: readonly UploadReport[];
}

/** One problem in a payload, with a path such as `meta.sha` or `reports[2].xml`. */
export interface PayloadError {
  readonly path: string;
  readonly message: string;
}

/** Outcome of a validator: the cleaned value, or every problem found. */
export type Validated<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errors: readonly PayloadError[] };

/** Most reports in one upload. */
export const MAX_REPORTS = 100;
/** Longest single report, in characters. */
export const MAX_REPORT_LENGTH = 10_000_000;
/** Longest total of all reports in one upload, in characters. */
export const MAX_UPLOAD_LENGTH = 50_000_000;
/** Highest run attempt accepted. GitHub allows far fewer reruns. */
export const MAX_ATTEMPT = 100;
/** Longest workflow, job or branch name. */
export const MAX_NAME_LENGTH = 255;
/** Longest report name (a workspace path). */
export const MAX_REPORT_NAME_LENGTH = 500;

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
/** C0 controls, DEL and C1 controls. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/**
 * Line and paragraph separators, which many renderers treat as a newline, and bidi
 * controls, which can make a name display reversed. Zero-width joiners stay allowed
 * so emoji sequences in workflow names still work.
 */
const LINE_OR_BIDI = /[\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** Earliest and latest instants whose UTC ISO string has a four-digit year. */
const MIN_TIME = new Date(0).setUTCFullYear(0, 0, 1); // Date.UTC would read year 0 as 1900.
const MAX_TIME = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/**
 * Reads an ISO 8601 time with a zone into epoch milliseconds. Unlike `Date.parse`, an
 * out-of-range part such as February 30 or hour 24 is rejected instead of rolled over.
 */
function parseIsoTime(text: string): number | undefined {
  const m = ISO_TIME.exec(text);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  local.setUTCFullYear(year); // Date.UTC maps years 0-99 to 1900-1999.
  const exact = local.getUTCFullYear() === year && local.getUTCMonth() === month - 1 && local.getUTCDate() === day
    && local.getUTCHours() === hour && local.getUTCMinutes() === minute && local.getUTCSeconds() === second;
  const offsetHours = Number(m[9] ?? 0);
  const offsetMinutes = Number(m[10] ?? 0);
  if (!exact || offsetHours > 23 || offsetMinutes > 59) return undefined;
  const offset = (m[8] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  const millis = Number((m[7] ?? '').padEnd(3, '0').slice(0, 3));
  const time = local.getTime() + millis - offset;
  return time >= MIN_TIME && time <= MAX_TIME ? time : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks a plain one-line name; returns an error message or undefined. */
function nameProblem(value: unknown, max: number = MAX_NAME_LENGTH): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return 'must be a non-empty string';
  if (value.length > max) return `must be at most ${max} characters`;
  if (CONTROL.test(value)) return 'must not contain control characters';
  return LINE_OR_BIDI.test(value) ? 'must not contain line separators or bidi controls' : undefined;
}

/**
 * Validates run metadata from an upload. Unknown keys are ignored and dropped, so a newer
 * Action can add fields without breaking an older server. The SHA is lower-cased, the OS
 * lower-cased (`macOS` → `macos`) and `startedAt` normalised to UTC.
 */
export function parseRunMeta(value: unknown, path = 'meta'): Validated<RunMeta> {
  if (!isRecord(value)) return { ok: false, errors: [{ path, message: 'must be an object' }] };
  const errors: PayloadError[] = [];
  const fail = (key: string, message: string): void => {
    errors.push({ path: `${path}.${key}`, message });
  };
  const { repo, workflow, job, runId, attempt, sha, branch, os, startedAt } = value;

  if (typeof repo !== 'string' || !REPO.test(repo)) fail('repo', 'must be owner/name');
  for (const [key, field] of [['workflow', workflow], ['job', job], ['branch', branch]] as const) {
    const problem = nameProblem(field);
    if (problem) fail(key, problem);
  }
  if (!Number.isSafeInteger(runId) || (runId as number) < 1) fail('runId', 'must be a positive integer');
  if (!Number.isSafeInteger(attempt) || (attempt as number) < 1 || (attempt as number) > MAX_ATTEMPT) {
    fail('attempt', `must be an integer from 1 to ${MAX_ATTEMPT}`);
  }
  if (typeof sha !== 'string' || !SHA.test(sha)) fail('sha', 'must be a 40- or 64-character hex commit SHA');
  const osName = typeof os === 'string' ? os.toLowerCase() : undefined;
  if (!RUNNER_OSES.includes(osName as RunnerOs)) fail('os', `must be one of ${RUNNER_OSES.join(', ')}`);
  const time = typeof startedAt === 'string' ? parseIsoTime(startedAt) : undefined;
  if (time === undefined) fail('startedAt', 'must be an ISO 8601 time with a time zone');

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      repo: repo as string,
      workflow: workflow as string,
      job: job as string,
      runId: runId as number,
      attempt: attempt as number,
      sha: (sha as string).toLowerCase(),
      branch: branch as string,
      os: osName as RunnerOs,
      startedAt: new Date(time as number).toISOString(),
    },
  };
}

/**
 * Validates an upload: `meta` as in {@link parseRunMeta} and 1 to {@link MAX_REPORTS}
 * reports with a name and XML text, within {@link MAX_REPORT_LENGTH} each and
 * {@link MAX_UPLOAD_LENGTH} in total. The XML itself is parsed later by `normaliseJunit`.
 * Returns every problem found, so the Action can print them all at once.
 */
export function parseUpload(value: unknown): Validated<UploadPayload> {
  if (!isRecord(value)) return { ok: false, errors: [{ path: '', message: 'payload must be an object' }] };
  const meta = parseRunMeta(value['meta']);
  const errors: PayloadError[] = meta.ok ? [] : [...meta.errors];
  const reports: UploadReport[] = [];
  const raw = value['reports'];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REPORTS) {
    errors.push({ path: 'reports', message: `must be an array of 1 to ${MAX_REPORTS} reports` });
  } else {
    let total = 0;
    raw.forEach((report: unknown, i) => {
      const at = `reports[${i}]`;
      if (!isRecord(report)) {
        errors.push({ path: at, message: 'must be an object' });
        return;
      }
      const problem = nameProblem(report['name'], MAX_REPORT_NAME_LENGTH);
      if (problem) errors.push({ path: `${at}.name`, message: problem });
      const xml = report['xml'];
      if (typeof xml !== 'string' || xml.trim() === '') {
        errors.push({ path: `${at}.xml`, message: 'must be a non-empty string' });
      } else if (xml.length > MAX_REPORT_LENGTH) {
        errors.push({ path: `${at}.xml`, message: `must be at most ${MAX_REPORT_LENGTH} characters` });
      } else {
        total += xml.length;
        if (!problem) reports.push({ name: report['name'] as string, xml });
      }
    });
    if (total > MAX_UPLOAD_LENGTH) errors.push({ path: 'reports', message: `must total at most ${MAX_UPLOAD_LENGTH} characters` });
  }
  if (!meta.ok || errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { meta: meta.value, reports } };
}

/** Pairs each result from one job with that job's metadata. */
export function toObservations(meta: RunMeta, results: readonly TestResult[]): Observation[] {
  return results.map((result) => ({ meta, result }));
}
