import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { HttpClient } from 'forge-core/http';

/** Issuer of GitHub Actions OIDC tokens. */
export const GITHUB_ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';
/** Where GitHub publishes the keys that sign those tokens. */
export const GITHUB_ACTIONS_JWKS_URL = `${GITHUB_ACTIONS_ISSUER}/.well-known/jwks`;
/** How long fetched keys are kept. */
export const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;
/** Shortest time between two fetches caused by an unknown key id, so bad tokens cannot make us hammer GitHub. */
export const MIN_REFETCH_MS = 60 * 1000;
/** Allowed clock difference when checking `exp`, `nbf` and `iat`, in seconds. */
export const CLOCK_SKEW_S = 60;
/** Longest token accepted, in characters. */
export const MAX_TOKEN_LENGTH = 8 * 1024;

/** The claims of a verified token that the ingest server uses. */
export interface OidcClaims {
  /** `owner/name`, as GitHub spells it. */
  readonly repository: string;
  /** `run_id`, when the token has one. */
  readonly runId?: number;
  /** `run_attempt`, when the token has one. */
  readonly runAttempt?: number;
}

/** Why a token was refused. Messages are fixed strings and never quote the token. */
export type TokenCheck = { readonly ok: true; readonly claims: OidcClaims } | { readonly ok: false; readonly reason: string };

/** Looks up a signing key by its `kid`. */
export interface KeySource {
  key(kid: string): Promise<KeyObject | undefined>;
}

/** Options for {@link createJwksKeySource}. */
export interface JwksOptions {
  readonly http: HttpClient;
  readonly url?: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

/**
 * A {@link KeySource} that reads RSA keys from a JWKS URL through forge-core's HTTP client and
 * caches them for `ttlMs`. An unknown `kid` refetches at most once per {@link MIN_REFETCH_MS}.
 * A failed fetch keeps the keys already cached. Lookups made while a fetch is running wait for it.
 */
export function createJwksKeySource(options: JwksOptions): KeySource {
  const { http, url = GITHUB_ACTIONS_JWKS_URL, ttlMs = DEFAULT_JWKS_TTL_MS, now = Date.now } = options;
  let keys = new Map<string, KeyObject>();
  let fetchedAt = -Infinity;

  const refresh = async (): Promise<void> => {
    fetchedAt = now();
    const response = await http.request({ method: 'GET', url, headers: { accept: 'application/json' } });
    if (!response.ok || response.value.status !== 200) return;
    let body: unknown;
    try {
      body = JSON.parse(response.value.body);
    } catch {
      return;
    }
    const list = (body as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(list)) return;
    const next = new Map<string, KeyObject>();
    for (const jwk of list as unknown[]) {
      const entry = jwk as Record<string, unknown> | null;
      if (entry === null || typeof entry !== 'object' || entry['kty'] !== 'RSA' || typeof entry['kid'] !== 'string') continue;
      if (entry['use'] !== undefined && entry['use'] !== 'sig') continue;
      try {
        next.set(entry['kid'], createPublicKey({ key: { kty: 'RSA', n: entry['n'], e: entry['e'] } as never, format: 'jwk' }));
      } catch {
        // A malformed key is skipped; the others still work.
      }
    }
    keys = next;
  };
  // Callers that arrive while a fetch is running wait for it instead of reading the old keys.
  let inFlight: Promise<void> | undefined;

  return {
    async key(kid: string): Promise<KeyObject | undefined> {
      const age = now() - fetchedAt;
      if (inFlight === undefined && (age >= ttlMs || (!keys.has(kid) && age >= MIN_REFETCH_MS))) {
        inFlight = refresh().finally(() => {
          inFlight = undefined;
        });
      }
      if (inFlight !== undefined) await inFlight;
      return keys.get(kid);
    },
  };
}

/** What {@link verifyOidcToken} checks the token against. */
export interface VerifyOptions {
  readonly keys: KeySource;
  /** Expected `aud`, the audience the upload Action asked for. */
  readonly audience: string;
  readonly issuer?: string;
  /** Current time in milliseconds. */
  readonly now?: number;
}

const BASE64URL = /^[A-Za-z0-9_-]*$/;
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

function decodeJson(part: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : undefined;
}

/**
 * Verifies a GitHub Actions OIDC token (a compact RS256 JWT): the signature against the key
 * named by `kid`, then `iss`, `aud` (a string or a list), `exp`, `nbf` and `iat` with
 * {@link CLOCK_SKEW_S} of leeway, and a well-formed `repository` claim. Never throws for a bad token.
 */
export async function verifyOidcToken(token: string, options: VerifyOptions): Promise<TokenCheck> {
  const refuse = (reason: string): TokenCheck => ({ ok: false, reason });
  const { issuer = GITHUB_ACTIONS_ISSUER, audience } = options;
  if (token.length > MAX_TOKEN_LENGTH) return refuse('token is too long');
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((p) => p !== '' && BASE64URL.test(p))) return refuse('token is not a JWT');
  const [head, body, signature] = parts as [string, string, string];
  const header = decodeJson(head);
  if (header?.['alg'] !== 'RS256' || typeof header['kid'] !== 'string') return refuse('token must be RS256 with a key id');
  const key = await options.keys.key(header['kid']);
  if (key === undefined) return refuse('token is signed with an unknown key');
  if (!verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) {
    return refuse('token signature is invalid');
  }
  const claims = decodeJson(body);
  if (claims === undefined) return refuse('token claims are not JSON');
  if (claims['iss'] !== issuer) return refuse('token issuer is wrong');
  const aud = claims['aud'];
  if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) return refuse('token audience is wrong');
  const nowS = (options.now ?? Date.now()) / 1000;
  const { exp, nbf, iat } = claims;
  if (typeof exp !== 'number' || exp + CLOCK_SKEW_S <= nowS) return refuse('token has expired');
  if (nbf !== undefined && (typeof nbf !== 'number' || nbf - CLOCK_SKEW_S > nowS)) return refuse('token is not valid yet');
  if (iat !== undefined && (typeof iat !== 'number' || iat - CLOCK_SKEW_S > nowS)) return refuse('token is not valid yet');
  const repository = claims['repository'];
  if (typeof repository !== 'string' || !REPOSITORY.test(repository)) return refuse('token has no repository claim');
  const runId = positiveInt(claims['run_id']);
  const runAttempt = positiveInt(claims['run_attempt']);
  return {
    ok: true,
    claims: { repository, ...(runId === undefined ? {} : { runId }), ...(runAttempt === undefined ? {} : { runAttempt }) },
  };
}
