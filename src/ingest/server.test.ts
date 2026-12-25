import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { FakeHttpClient, jsonResponse } from 'forge-core/http';
import { createMemoryStore } from '../store/memory.ts';
import { createJwksKeySource, GITHUB_ACTIONS_ISSUER, MIN_REFETCH_MS, verifyOidcToken, type KeySource } from './oidc.ts';
import { createIngestHandler, UPLOAD_PATH, type IngestDeps } from './server.ts';

const NOW = Date.parse('2026-12-26T00:00:00Z');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] };

function jwt(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = 'k1'): string {
  const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');
  const input = `${enc({ alg: 'RS256', typ: 'JWT', kid })}.${enc(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}

const goodClaims = {
  iss: GITHUB_ACTIONS_ISSUER,
  aud: 'flakehound',
  repository: 'octo/app',
  run_id: '42',
  run_attempt: '1',
  iat: NOW / 1000 - 10,
  nbf: NOW / 1000 - 10,
  exp: NOW / 1000 + 300,
};

const meta = {
  repo: 'octo/app',
  workflow: 'ci',
  job: 'test',
  runId: 42,
  attempt: 1,
  sha: 'a'.repeat(40),
  branch: '7/merge',
  os: 'linux',
  startedAt: '2026-12-25T23:59:00Z',
};
const xml = '<testsuite name="s"><testcase classname="c" name="ok"/><testcase classname="c" name="bad"><failure message="boom"/></testcase></testsuite>';

describe('ingest server', () => {
  const store = createMemoryStore();
  const stored: unknown[] = [];
  let server: Server;
  let url: string;
  const http = new FakeHttpClient(() => jsonResponse(200, jwks));
  const keys = createJwksKeySource({ http, now: () => NOW });
  const deps: IngestDeps = {
    verify: (token) => verifyOidcToken(token, { keys, audience: 'flakehound', now: NOW }),
    installationFor: async (repo) => (repo === 'octo/app' ? 7 : undefined),
    store,
    maxBodyBytes: 64 * 1024,
    onStored: (upload) => void stored.push(upload),
  };

  before(async () => {
    server = createServer((req, res) => void createIngestHandler(deps)(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${UPLOAD_PATH}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const post = async (body: unknown, token?: string): Promise<{ status: number; json: Record<string, unknown> }> => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it('stores a valid upload and replies 202 with the count; a repeat is not stored again', async () => {
    const first = await post({ meta, reports: [{ name: 'junit.xml', xml }] }, jwt(goodClaims));
    assert.deepEqual([first.status, first.json], [202, { accepted: 2, stored: true }]);
    const again = await post({ meta, reports: [{ name: 'junit.xml', xml }] }, jwt(goodClaims));
    assert.deepEqual([again.status, again.json], [202, { accepted: 2, stored: false }]);
    const history = await store.history({ repo: 'octo/app', window: { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' } });
    assert.equal(history.length, 2);
    assert.equal(stored.length, 1);
    assert.equal(http.requests.length, 1, 'JWKS fetched once and cached');
  });

  it('refuses a wrong audience, an expired token, a bad signature and a missing token with 401', async () => {
    const body = { meta, reports: [{ name: 'junit.xml', xml }] };
    for (const [token, reason] of [
      [jwt({ ...goodClaims, aud: 'someone-else' }), 'token audience is wrong'],
      [jwt({ ...goodClaims, exp: NOW / 1000 - 120 }), 'token has expired'],
      [jwt(goodClaims, other.privateKey), 'token signature is invalid'],
      [jwt({ ...goodClaims, iss: 'https://evil.example' }), 'token issuer is wrong'],
      [undefined, 'missing bearer token'],
      ['not-a-jwt', 'token is not a JWT'],
    ] as const) {
      const res = await post(body, token);
      assert.deepEqual([res.status, res.json], [401, { error: reason }]);
    }
  });

  it('refuses a token for another repository or run, and a repo without an installation', async () => {
    const body = { meta, reports: [{ name: 'junit.xml', xml }] };
    assert.equal((await post(body, jwt({ ...goodClaims, repository: 'octo/other' }))).json['error'], 'token is for another repository');
    assert.equal((await post(body, jwt({ ...goodClaims, run_id: '43' }))).json['error'], 'token is for another run');
    const orphan = { meta: { ...meta, repo: 'lone/repo' }, reports: [{ name: 'junit.xml', xml }] };
    const res = await post(orphan, jwt({ ...goodClaims, repository: 'lone/repo' }));
    assert.deepEqual([res.status, res.json], [401, { error: 'the FlakeHound app is not installed on this repository' }]);
  });

  it('replies 413 to an oversized body', async () => {
    const big = { meta, reports: [{ name: 'junit.xml', xml: `<t>${'x'.repeat(70 * 1024)}</t>` }] };
    const res = await post(big, jwt(goodClaims));
    assert.deepEqual([res.status, res.json], [413, { error: 'body is too large' }]);
  });

  it('replies 400 to invalid XML, an invalid payload and non-JSON without echoing the input', async () => {
    const secret = '<x>SECRET-MARKER';
    const badXml = await post({ meta: { ...meta, runId: 42 }, reports: [{ name: 'a.xml', xml: secret }] }, jwt(goodClaims));
    assert.equal(badXml.status, 400);
    assert.equal(badXml.json['error'], 'invalid JUnit XML');
    assert.ok(!JSON.stringify(badXml.json).includes('SECRET'));
    const nul = await post({ meta, reports: [{ name: 'a.xml', xml: '<testsuite name="a\u0000"/>' }] }, jwt(goodClaims));
    assert.equal(nul.status, 400);
    const badMeta = await post({ meta: { ...meta, sha: 'SECRET' }, reports: [] }, jwt(goodClaims));
    assert.deepEqual(badMeta.json, { error: 'invalid payload', problems: ['meta.sha: must be a 40- or 64-character hex commit SHA', 'reports: must be an array of 1 to 100 reports'] });
    const notJson = await post('SECRET{', jwt(goodClaims));
    assert.deepEqual([notJson.status, notJson.json], [400, { error: 'body must be UTF-8 JSON' }]);
  });

  it('answers other paths with 404 and other methods with 405', async () => {
    assert.equal((await fetch(url.replace(UPLOAD_PATH, '/v1/other'), { method: 'POST' })).status, 404);
    const get = await fetch(url);
    assert.deepEqual([get.status, get.headers.get('allow')], [405, 'POST']);
  });
});

describe('createJwksKeySource', () => {
  it('refetches for an unknown key id at most once per minute and keeps keys after a failed fetch', async () => {
    let now = NOW;
    let reply = jsonResponse(200, jwks);
    const http = new FakeHttpClient(() => reply);
    const keys: KeySource = createJwksKeySource({ http, now: () => now });
    assert.ok(await keys.key('k1'));
    assert.equal(await keys.key('k2'), undefined);
    assert.equal(await keys.key('k2'), undefined);
    assert.equal(http.requests.length, 1);
    now += MIN_REFETCH_MS;
    reply = jsonResponse(500, {});
    assert.equal(await keys.key('k2'), undefined);
    assert.equal(http.requests.length, 2);
    assert.ok(await keys.key('k1'), 'cached key survives a failed refetch');
  });
});
