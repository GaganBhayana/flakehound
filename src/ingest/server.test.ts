import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { FakeHttpClient, jsonResponse } from 'forge-core/http';
import { createMemoryStore } from '../store/memory.ts';
import { MAX_REPORT_LENGTH, MAX_REPORT_NAME_LENGTH, MAX_REPORTS, MAX_UPLOAD_LENGTH } from '../model.ts';
import { CLOCK_SKEW_S, createJwksKeySource, GITHUB_ACTIONS_ISSUER, MIN_REFETCH_MS, verifyOidcToken, type KeySource } from './oidc.ts';
import { createIngestHandler, DEFAULT_MAX_BODY_BYTES, UPLOAD_PATH, type IngestDeps } from './server.ts';

const NOW = Date.parse('2026-12-26T00:00:00Z');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] };

const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

function jwt(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = 'k1'): string {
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

/** Unsigned (`alg: none`) and HS256 tokens, the second keyed with the RSA public key as the HMAC secret. */
function algorithmConfusion(): Array<[string, string]> {
  const reason = 'token must be RS256 with a key id';
  const body = enc(goodClaims);
  const none = enc({ alg: 'none', typ: 'JWT', kid: 'k1' });
  const hsInput = `${enc({ alg: 'HS256', typ: 'JWT', kid: 'k1' })}.${body}`;
  const secret = publicKey.export({ format: 'pem', type: 'spki' });
  const hs256 = `${hsInput}.${createHmac('sha256', secret).update(hsInput).digest('base64url')}`;
  return [[`${none}.${body}.`, 'token is not a JWT'], [`${none}.${body}.AA`, reason], [hs256, reason]];
}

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
      [jwt(goodClaims, privateKey, 'unknown'), 'token is signed with an unknown key'],
      [jwt({ ...goodClaims, nbf: NOW / 1000 + CLOCK_SKEW_S + 1 }), 'token is not valid yet'],
      [jwt({ ...goodClaims, iat: NOW / 1000 + CLOCK_SKEW_S + 1 }), 'token is not valid yet'],
      ...algorithmConfusion(),
    ] as const) {
      const res = await post(body, token);
      assert.deepEqual([res.status, res.json], [401, { error: reason }]);
    }
  });

  it('refuses a token for another repository or run, and a repo without an installation', async () => {
    const body = { meta, reports: [{ name: 'junit.xml', xml }] };
    assert.equal((await post(body, jwt({ ...goodClaims, repository: 'octo/other' }))).json['error'], 'token is for another repository');
    assert.equal((await post(body, jwt({ ...goodClaims, run_id: '43' }))).json['error'], 'token is for another run');
    assert.equal((await post(body, jwt({ ...goodClaims, run_attempt: '2' }))).json['error'], 'token is for another run attempt');
    const orphan = { meta: { ...meta, repo: 'lone/repo' }, reports: [{ name: 'junit.xml', xml }] };
    const res = await post(orphan, jwt({ ...goodClaims, repository: 'lone/repo' }));
    assert.deepEqual([res.status, res.json], [401, { error: 'the FlakeHound app is not installed on this repository' }]);
  });

  it('replies 413 to an oversized body', async () => {
    const big = { meta, reports: [{ name: 'junit.xml', xml: `<t>${'x'.repeat(70 * 1024)}</t>` }] };
    const res = await post(big, jwt(goodClaims));
    assert.deepEqual([res.status, res.json], [413, { error: 'body is too large' }]);
  });

  it('replies 413 to a chunked body that grows past the cap without a content-length', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: { authorization: `Bearer ${jwt(goodClaims)}`, 'transfer-encoding': 'chunked' } }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve(`${res.statusCode} ${text}`));
      });
      req.on('error', reject);
      const chunk = Buffer.alloc(16 * 1024, 'x');
      let sent = 0;
      const write = (): void => {
        while (sent < 8) {
          sent++;
          if (!req.write(chunk)) return void req.once('drain', write);
        }
        req.end();
      };
      write();
    });
    assert.equal(reply, '413 {"error":"body is too large"}');
  });

  it('fits the largest upload the Action can send in the default body cap, even when every byte is escaped', () => {
    // Worst case: reports of only `"`, which JSON writes as two bytes each.
    const reports = MAX_UPLOAD_LENGTH / MAX_REPORT_LENGTH;
    const reportJson = Buffer.byteLength(JSON.stringify('"'.repeat(MAX_REPORT_LENGTH)));
    const name = '名'.repeat(MAX_REPORT_NAME_LENGTH);
    const rest = Buffer.byteLength(JSON.stringify({ meta, reports: Array.from({ length: MAX_REPORTS }, () => ({ name, xml: '' })) }));
    assert.ok(reports * reportJson + rest <= DEFAULT_MAX_BODY_BYTES);
  });

  it('still replies 202 when the onStored hook fails, so a retry is not needed', async () => {
    const own = createMemoryStore();
    const handler = createIngestHandler({ ...deps, store: own, onStored: () => Promise.reject(new Error('queue down')) });
    const failing = createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => failing.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(failing.address() as AddressInfo).port}${UPLOAD_PATH}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt(goodClaims)}` },
        body: JSON.stringify({ meta, reports: [{ name: 'junit.xml', xml }] }),
      });
      assert.deepEqual([res.status, await res.json()], [202, { accepted: 2, stored: true }]);
      assert.equal((await own.testsOnSha({ repo: 'octo/app', sha: meta.sha })).length, 2);
    } finally {
      await new Promise<void>((resolve) => failing.close(() => resolve()));
    }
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

  it('makes lookups that arrive during a fetch wait for it, so a cold start refuses no one', async () => {
    const http = new FakeHttpClient(() => jsonResponse(200, jwks));
    const keys = createJwksKeySource({ http, now: () => NOW });
    const found = await Promise.all([keys.key('k1'), keys.key('k1'), keys.key('k1')]);
    assert.deepEqual(found.map((key) => key !== undefined), [true, true, true]);
    assert.equal(http.requests.length, 1);
  });
});

describe('verifyOidcToken', () => {
  const keys: KeySource = { key: async (kid) => (kid === 'k1' ? publicKey : undefined) };
  const check = (claims: Record<string, unknown>) => verifyOidcToken(jwt(claims), { keys, audience: 'flakehound', now: NOW });

  it('accepts an expiry inside the clock skew and an audience list, and refuses one just past it', async () => {
    assert.equal((await check({ ...goodClaims, exp: NOW / 1000 - CLOCK_SKEW_S + 1 })).ok, true);
    assert.equal((await check({ ...goodClaims, aud: ['other', 'flakehound'] })).ok, true);
    assert.deepEqual(await check({ ...goodClaims, exp: NOW / 1000 - CLOCK_SKEW_S }), { ok: false, reason: 'token has expired' });
    assert.deepEqual(await check({ ...goodClaims, exp: String(goodClaims.exp) }), { ok: false, reason: 'token has expired' });
  });
});
