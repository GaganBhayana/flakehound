import { isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { MAX_REPORTS, MAX_REPORT_LENGTH, MAX_REPORT_NAME_LENGTH, MAX_UPLOAD_LENGTH, parseUpload, type UploadPayload } from '../model.ts';
import { collectReports, MAX_PATTERNS, patternProblem, type SkippedFile } from './files.ts';

/** Patterns searched when the `paths` input is empty. */
export const DEFAULT_PATTERNS: readonly string[] = ['**/junit*.xml', '**/TEST-*.xml'];
/** OIDC audience requested when the `audience` input is empty. */
export const DEFAULT_AUDIENCE = 'flakehound';
/** How long the token request and the upload may take each, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** A response as much of `fetch` as the Action uses. */
export interface FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  json(): Promise<unknown>;
}

/** The part of `fetch` the Action uses; tests pass a fake. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchResponse>;

/** What the upload needs from its surroundings. */
export interface UploadDeps {
  /** Environment variables: `INPUT_*` inputs, `GITHUB_*`, `RUNNER_OS` and the OIDC request pair. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: FetchLike;
  /** Receives each output line (workflow commands included). */
  readonly log: (line: string) => void;
  /** Current time; used as the run's `startedAt` because Actions exposes no job start time. */
  readonly now?: () => Date;
}

/** Why an upload did not happen. */
export type UploadErrorCode = 'INVALID_INPUT' | 'WORKSPACE' | 'INVALID_PAYLOAD' | 'NO_OIDC' | 'OIDC_FAILED' | 'UPLOAD_FAILED';

/** Outcome of {@link runUpload}. */
export interface UploadOutcome {
  /** True when the reports were accepted, or when there was nothing to upload. */
  readonly ok: boolean;
  /** Workspace-relative paths of the reports sent (or that would have been). */
  readonly files: readonly string[];
  readonly skipped: readonly SkippedFile[];
  /** HTTP status of the upload, when it was sent. */
  readonly status?: number;
  readonly error?: { readonly code: UploadErrorCode; readonly message: string };
  /** 1 only when the upload failed and `fail-on-error` is `true`. */
  readonly exitCode: 0 | 1;
}

interface Inputs {
  readonly ingestUrl: string;
  readonly audience: string;
  readonly patterns: readonly string[];
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly failOnError: boolean;
}

/** Escapes text for a workflow command, so a file name cannot start a new command. */
export function escapeCommandData(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function input(env: UploadDeps['env'], name: string): string {
  return (env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
}

function readInputs(env: UploadDeps['env']): { ok: true; value: Inputs } | { ok: false; message: string } {
  const failOnError = input(env, 'fail-on-error').toLowerCase() === 'true';
  const url = input(env, 'ingest-url');
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  const local = parsed?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!parsed || (parsed.protocol !== 'https:' && !local) || parsed.username !== '' || parsed.password !== '') {
    return { ok: false, message: 'input ingest-url must be an https:// URL without credentials' };
  }
  const audience = input(env, 'audience') || DEFAULT_AUDIENCE;
  if (!/^[\x21-\x7e]{1,200}$/.test(audience)) return { ok: false, message: 'input audience must be 1 to 200 printable ASCII characters' };
  const lines = input(env, 'paths').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  const patterns = lines.length > 0 ? lines : DEFAULT_PATTERNS;
  if (patterns.length > MAX_PATTERNS) return { ok: false, message: `input paths has more than ${MAX_PATTERNS} patterns` };
  for (const [i, pattern] of patterns.entries()) {
    const problem = patternProblem(pattern);
    if (problem) return { ok: false, message: `input paths, line ${i + 1}, ${problem}` };
  }
  const maxFiles = limitInput(env, 'max-files', MAX_REPORTS);
  const maxBytes = limitInput(env, 'max-bytes', MAX_UPLOAD_LENGTH);
  if (maxFiles === undefined) return { ok: false, message: `input max-files must be an integer from 1 to ${MAX_REPORTS}` };
  if (maxBytes === undefined) return { ok: false, message: `input max-bytes must be an integer from 1 to ${MAX_UPLOAD_LENGTH}` };
  return { ok: true, value: { ingestUrl: parsed.href, audience, patterns, maxFiles, maxBytes, failOnError } };
}

function limitInput(env: UploadDeps['env'], name: string, max: number): number | undefined {
  const text = input(env, name);
  if (text === '') return max;
  const value = /^\d{1,12}$/.test(text) ? Number(text) : NaN;
  return value >= 1 && value <= max ? value : undefined;
}

function envNumber(text: string | undefined): number {
  return text !== undefined && /^\d{1,15}$/.test(text) ? Number(text) : NaN;
}

/**
 * Runs the upload Action: finds the JUnit reports in `GITHUB_WORKSPACE`, builds the payload
 * from the `GITHUB_*` variables, checks it with `parseUpload`, asks Actions for an OIDC token
 * for the configured audience and posts the payload to `ingest-url` with it. Problems are
 * printed as warnings and give exit code 0, unless `fail-on-error` is `true`. Never prints
 * the tokens or the report contents.
 */
export async function runUpload(deps: UploadDeps): Promise<UploadOutcome> {
  const { env, log } = deps;
  const failOnError = input(env, 'fail-on-error').toLowerCase() === 'true';
  let files: string[] = [];
  let skipped: readonly SkippedFile[] = [];
  const fail = (code: UploadErrorCode, message: string, status?: number): UploadOutcome => {
    log(`::${failOnError ? 'error' : 'warning'}::flakehound upload failed (${code}): ${escapeCommandData(message)}`);
    const outcome = { ok: false, files, skipped, error: { code, message }, exitCode: failOnError ? 1 : 0 } as const;
    return status === undefined ? outcome : { ...outcome, status };
  };

  const inputs = readInputs(env);
  if (!inputs.ok) return fail('INVALID_INPUT', inputs.message);
  const workspace = env['GITHUB_WORKSPACE'];
  if (!workspace || !isAbsolute(workspace)) return fail('WORKSPACE', 'GITHUB_WORKSPACE is not set to an absolute path');
  let root: string;
  try {
    root = await realpath(workspace);
  } catch {
    return fail('WORKSPACE', 'GITHUB_WORKSPACE does not exist');
  }

  const found = await collectReports(root, inputs.value.patterns, {
    maxFiles: inputs.value.maxFiles,
    maxBytes: inputs.value.maxBytes,
    maxFileBytes: MAX_REPORT_LENGTH,
    maxNameLength: MAX_REPORT_NAME_LENGTH,
  });
  files = found.files.map((file) => file.path);
  skipped = found.skipped;
  for (const skip of skipped) log(`::warning::flakehound skipped ${escapeCommandData(JSON.stringify(skip.path))}: ${skip.reason}`);
  if (found.walkLimitHit) log('::warning::flakehound stopped searching after 100000 entries; narrow the paths input');
  if (found.files.length === 0) {
    log('::warning::flakehound found no JUnit reports matching the paths input; nothing uploaded');
    return { ok: true, files, skipped, exitCode: 0 };
  }

  const payload = {
    meta: {
      repo: env['GITHUB_REPOSITORY'],
      workflow: env['GITHUB_WORKFLOW'],
      job: env['GITHUB_JOB'],
      runId: envNumber(env['GITHUB_RUN_ID']),
      attempt: envNumber(env['GITHUB_RUN_ATTEMPT'] ?? '1'),
      sha: env['GITHUB_SHA'],
      branch: env['GITHUB_REF_NAME'],
      os: env['RUNNER_OS'],
      startedAt: (deps.now ?? (() => new Date()))().toISOString(),
    },
    reports: found.files.map((file) => ({ name: file.path, xml: file.xml })),
  };
  const checked = parseUpload(payload);
  if (!checked.ok) return fail('INVALID_PAYLOAD', checked.errors.map((e) => `${e.path} ${e.message}`).join('; '));

  const token = await requestOidcToken(deps, inputs.value.audience);
  if (!token.ok) return fail(token.code, token.message);
  return send(deps, inputs.value.ingestUrl, token.value, checked.value, { files, skipped, fail });
}

async function requestOidcToken(
  deps: UploadDeps,
  audience: string,
): Promise<{ ok: true; value: string } | { ok: false; code: 'NO_OIDC' | 'OIDC_FAILED'; message: string }> {
  const requestUrl = deps.env['ACTIONS_ID_TOKEN_REQUEST_URL'];
  const requestToken = deps.env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
  if (!requestUrl || !requestToken) {
    return { ok: false, code: 'NO_OIDC', message: 'no OIDC token available; add `permissions: id-token: write` to the workflow or job' };
  }
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return { ok: false, code: 'OIDC_FAILED', message: 'ACTIONS_ID_TOKEN_REQUEST_URL is not a URL' };
  }
  url.searchParams.set('audience', audience);
  try {
    const response = await deps.fetch(url.href, {
      method: 'GET',
      headers: { authorization: `bearer ${requestToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, code: 'OIDC_FAILED', message: `the OIDC token request answered ${response.status}` };
    const body = await response.json();
    const value = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['value'] : undefined;
    if (typeof value !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) {
      return { ok: false, code: 'OIDC_FAILED', message: 'the OIDC token response has no token' };
    }
    return { ok: true, value };
  } catch {
    return { ok: false, code: 'OIDC_FAILED', message: 'the OIDC token request did not complete' };
  }
}

async function send(
  deps: UploadDeps,
  ingestUrl: string,
  token: string,
  payload: UploadPayload,
  ctx: { files: string[]; skipped: readonly SkippedFile[]; fail: (code: UploadErrorCode, message: string, status?: number) => UploadOutcome },
): Promise<UploadOutcome> {
  let status: number;
  try {
    const response = await deps.fetch(ingestUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    status = response.status;
    if (!response.ok) return ctx.fail('UPLOAD_FAILED', `the ingest server answered ${status}`, status);
  } catch {
    return ctx.fail('UPLOAD_FAILED', 'the upload request did not complete');
  }
  deps.log(`flakehound uploaded ${payload.reports.length} report(s) for ${payload.meta.repo} run ${payload.meta.runId} attempt ${payload.meta.attempt}`);
  return { ok: true, files: ctx.files, skipped: ctx.skipped, status, exitCode: 0 };
}
