import type { IncomingMessage, ServerResponse } from 'node:http';
import { normaliseJunit, type TestResult } from '../junit/normalise.ts';
import { MAX_UPLOAD_LENGTH, parseUpload, type RunMeta } from '../model.ts';
import type { ResultStore } from '../store/types.ts';
import type { TokenCheck } from './oidc.ts';

/** Path the upload Action posts to. */
export const UPLOAD_PATH = '/v1/uploads';
/**
 * Largest request body accepted, in bytes. The upload Action sends at most {@link MAX_UPLOAD_LENGTH}
 * bytes of reports, and JSON escaping turns each `"`, `\\`, newline, tab and CR into two bytes,
 * so its body can need up to twice that; 1 MiB more leaves room for metadata and report names.
 */
export const DEFAULT_MAX_BODY_BYTES = 2 * MAX_UPLOAD_LENGTH + 1024 * 1024;
/** Most problems listed in a 400 reply. */
export const MAX_PROBLEMS = 20;

/** What the ingest handler needs. */
export interface IngestDeps {
  /** Verifies the bearer token, usually `verifyOidcToken` with a JWKS key source. */
  readonly verify: (token: string) => Promise<TokenCheck>;
  /** The GitHub App installation id for `owner/name`, or undefined when the app is not installed there. */
  readonly installationFor: (repo: string) => Promise<number | undefined>;
  readonly store: ResultStore;
  readonly maxBodyBytes?: number;
  /**
   * Called after each stored upload, for example to queue the detector job. The results are
   * already stored, so an error it throws is ignored and the reply is still 202: it must
   * handle its own failures (a client retry gets `stored: false` and does not call it again).
   */
  readonly onStored?: (upload: { meta: RunMeta; installationId: number; results: number }) => void | Promise<void>;
}

type Reply = { status: number; body: Record<string, unknown> };

const fail = (status: number, error: string, problems?: string[]): Reply => ({ status, body: problems ? { error, problems } : { error } });

/** Reads the body up to `max` bytes; undefined when it is longer. */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Handles one upload request after routing: token, installation, body, payload, JUnit, store.
 * Replies never quote the request: problems name payload paths and fixed messages only.
 */
async function handleUpload(req: IncomingMessage, deps: IngestDeps): Promise<Reply> {
  const auth = req.headers['authorization'];
  const match = typeof auth === 'string' ? /^Bearer ([^\s]+)$/i.exec(auth) : null;
  if (!match?.[1]) return fail(401, 'missing bearer token');
  const check = await deps.verify(match[1]);
  if (!check.ok) return fail(401, check.reason);

  const body = await readBody(req, deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  if (body === undefined) return fail(413, 'body is too large');
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return fail(400, 'body must be UTF-8 JSON');
  }
  const payload = parseUpload(json);
  if (!payload.ok) return fail(400, 'invalid payload', payload.errors.slice(0, MAX_PROBLEMS).map((e) => `${e.path}: ${e.message}`));
  const { meta, reports } = payload.value;

  const { claims } = check;
  if (claims.repository.toLowerCase() !== meta.repo.toLowerCase()) return fail(401, 'token is for another repository');
  if (claims.runId !== undefined && claims.runId !== meta.runId) return fail(401, 'token is for another run');
  if (claims.runAttempt !== undefined && claims.runAttempt !== meta.attempt) return fail(401, 'token is for another run attempt');
  const installationId = await deps.installationFor(claims.repository);
  if (installationId === undefined) return fail(401, 'the FlakeHound app is not installed on this repository');

  const results: TestResult[] = [];
  const problems: string[] = [];
  reports.forEach((report, i) => {
    const parsed = normaliseJunit(report.xml);
    if (parsed.ok) results.push(...parsed.results);
    else problems.push(`reports[${i}].xml: not valid JUnit XML${parsed.error.line === undefined ? '' : ` (line ${parsed.error.line}, column ${parsed.error.column})`}`);
  });
  if (problems.length > 0) return fail(400, 'invalid JUnit XML', problems.slice(0, MAX_PROBLEMS));

  const stored = await deps.store.append({ ...meta, repo: claims.repository }, results);
  if (stored.stored) {
    try {
      await deps.onStored?.({ meta: { ...meta, repo: claims.repository }, installationId, results: stored.results });
    } catch {
      // The upload is stored; replying 500 would make the client retry into `stored: false`.
    }
  }
  return { status: 202, body: { accepted: results.length, stored: stored.stored } };
}

/**
 * Builds the `node:http` request handler for `POST /v1/uploads`. The bearer token must be a
 * GitHub Actions OIDC token for the repository named in the payload (and its run, when the
 * token says), and the app must be installed there. The body is capped, validated with
 * `parseUpload` and every report normalised before anything is stored. Replies are JSON:
 * 202 `{ accepted, stored }` (stored is false for a repeated upload), or 400/401/404/405/413
 * `{ error, problems? }` with short fixed reasons; unexpected errors are 500 without details.
 */
export function createIngestHandler(deps: IngestDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    let reply: Reply;
    const path = (req.url ?? '').split('?')[0];
    if (path !== UPLOAD_PATH) reply = fail(404, 'not found');
    else if (req.method !== 'POST') reply = fail(405, 'use POST');
    else {
      try {
        reply = await handleUpload(req, deps);
      } catch {
        reply = fail(500, 'internal error');
      }
    }
    const text = JSON.stringify(reply.body);
    res.writeHead(reply.status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      ...(reply.status === 405 ? { allow: 'POST' } : {}),
      ...(reply.status === 413 ? { connection: 'close' } : {}),
    });
    res.end(text);
  };
}
