import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseUpload } from '../model.ts';
import { runUpload, type FetchLike } from './upload.ts';

const FIXTURES = fileURLToPath(new URL('../../test/fixtures/junit/', import.meta.url));
const JWT = 'aaa.bbb.ccc';

async function workspace(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'fh-upload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'reports'));
  await copyFile(join(FIXTURES, 'jest.xml'), join(root, 'reports/junit.xml'));
  await copyFile(join(FIXTURES, 'surefire.xml'), join(root, 'reports/TEST-com.example.xml'));
  return root;
}

function baseEnv(root: string): Record<string, string> {
  return {
    'INPUT_INGEST-URL': 'https://ingest.example.test/v1/uploads',
    GITHUB_WORKSPACE: root,
    GITHUB_REPOSITORY: 'octo/app',
    GITHUB_WORKFLOW: 'ci',
    GITHUB_JOB: 'test',
    GITHUB_RUN_ID: '1234',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_SHA: 'A'.repeat(40),
    GITHUB_REF_NAME: 'main',
    RUNNER_OS: 'Linux',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.example.test/token?api-version=2.0',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-secret',
  };
}

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function fakeFetch(uploadStatus = 202, calls: Call[] = []): FetchLike {
  return async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) });
    if (url.startsWith('https://token.')) return { status: 200, ok: true, json: async () => ({ value: JWT }) };
    return { status: uploadStatus, ok: uploadStatus < 300, json: async () => ({}) };
  };
}

const NOW = () => new Date('2026-12-25T10:00:00Z');

test('finds the reports and posts a valid payload with the OIDC token', async (t) => {
  const root = await workspace(t);
  const calls: Call[] = [];
  const lines: string[] = [];
  const outcome = await runUpload({ env: baseEnv(root), fetch: fakeFetch(202, calls), log: (l) => lines.push(l), now: NOW });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.status, 202);
  assert.deepEqual(outcome.files, ['reports/TEST-com.example.xml', 'reports/junit.xml']);

  const [tokenCall, uploadCall] = calls;
  assert.ok(tokenCall && uploadCall);
  assert.equal(new URL(tokenCall.url).searchParams.get('audience'), 'flakehound');
  assert.equal(new URL(tokenCall.url).searchParams.get('api-version'), '2.0');
  assert.equal(tokenCall.headers['authorization'], 'bearer request-secret');
  assert.equal(uploadCall.url, 'https://ingest.example.test/v1/uploads');
  assert.equal(uploadCall.headers['authorization'], `Bearer ${JWT}`);
  const sent = parseUpload(JSON.parse(uploadCall.body!));
  assert.ok(sent.ok);
  assert.equal(sent.value.meta.sha, 'a'.repeat(40));
  assert.equal(sent.value.meta.attempt, 2);
  assert.equal(sent.value.meta.os, 'linux');
  assert.equal(sent.value.meta.startedAt, '2026-12-25T10:00:00.000Z');
  assert.equal(sent.value.reports.length, 2);
  assert.ok(lines.every((l) => !l.includes('request-secret') && !l.includes(JWT)));
});

test('applies the max-files cap and the paths input', async (t) => {
  const root = await workspace(t);
  const calls: Call[] = [];
  const env = { ...baseEnv(root), 'INPUT_MAX-FILES': '1', INPUT_PATHS: 'reports/*.xml\n' };
  const outcome = await runUpload({ env, fetch: fakeFetch(202, calls), log: () => {}, now: NOW });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.files, ['reports/TEST-com.example.xml']);
  assert.deepEqual(outcome.skipped, [{ path: 'reports/junit.xml', reason: 'max-files' }]);
  assert.equal(JSON.parse(calls[1]!.body!).reports.length, 1);
});

test('skips a symlinked report and escapes its name in the warning', async (t) => {
  const root = await workspace(t);
  const outside = await mkdtemp(join(tmpdir(), 'fh-out-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'x.xml'), '<testsuite/>');
  await symlink(join(outside, 'x.xml'), join(root, 'reports/junit-%0Aevil.xml'));
  const lines: string[] = [];
  const outcome = await runUpload({ env: baseEnv(root), fetch: fakeFetch(), log: (l) => lines.push(l), now: NOW });
  assert.deepEqual(outcome.skipped, [{ path: 'reports/junit-%0Aevil.xml', reason: 'symlink' }]);
  assert.ok(lines.some((l) => l.startsWith('::warning::') && l.includes('junit-%250Aevil.xml') && l.endsWith('symlink')));
});

test('an empty report is skipped and the other reports are still sent', async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, 'reports/junit-crashed.xml'), '');
  await writeFile(join(root, 'reports/TEST-blank.xml'), ' \n');
  const calls: Call[] = [];
  const outcome = await runUpload({ env: baseEnv(root), fetch: fakeFetch(202, calls), log: () => {}, now: NOW });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.files, ['reports/TEST-com.example.xml', 'reports/junit.xml']);
  assert.deepEqual(outcome.skipped, [
    { path: 'reports/TEST-blank.xml', reason: 'empty' },
    { path: 'reports/junit-crashed.xml', reason: 'empty' },
  ]);
  assert.equal(JSON.parse(calls[1]!.body!).reports.length, 2);
});

test('an upload error is a warning with exit code 0, or an error with fail-on-error', async (t) => {
  const root = await workspace(t);
  const lines: string[] = [];
  const soft = await runUpload({ env: baseEnv(root), fetch: fakeFetch(500), log: (l) => lines.push(l), now: NOW });
  assert.equal(soft.ok, false);
  assert.equal(soft.exitCode, 0);
  assert.equal(soft.status, 500);
  assert.equal(soft.error?.code, 'UPLOAD_FAILED');
  assert.ok(lines.some((l) => l.startsWith('::warning::flakehound upload failed (UPLOAD_FAILED)')));

  const thrown: FetchLike = async (url) => {
    if (url.startsWith('https://token.')) return { status: 200, ok: true, json: async () => ({ value: JWT }) };
    throw new TypeError('network down');
  };
  const hard = await runUpload({ env: { ...baseEnv(root), 'INPUT_FAIL-ON-ERROR': 'true' }, fetch: thrown, log: () => {}, now: NOW });
  assert.equal(hard.exitCode, 1);
  assert.equal(hard.error?.code, 'UPLOAD_FAILED');
});

test('a missing OIDC token is reported with the id-token permission hint', async (t) => {
  const root = await workspace(t);
  const env: Record<string, string> = baseEnv(root);
  delete env['ACTIONS_ID_TOKEN_REQUEST_URL'];
  delete env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
  const calls: Call[] = [];
  const lines: string[] = [];
  const outcome = await runUpload({ env, fetch: fakeFetch(202, calls), log: (l) => lines.push(l), now: NOW });
  assert.equal(outcome.error?.code, 'NO_OIDC');
  assert.match(outcome.error!.message, /permissions: id-token: write/);
  assert.equal(outcome.exitCode, 0);
  assert.equal(calls.length, 0);
});

test('bad inputs and metadata are reported before any request', async (t) => {
  const root = await workspace(t);
  const calls: Call[] = [];
  const run = (env: Record<string, string>) => runUpload({ env, fetch: fakeFetch(202, calls), log: () => {}, now: NOW });
  assert.equal((await run({ ...baseEnv(root), 'INPUT_INGEST-URL': 'http://ingest.example.test/' })).error?.code, 'INVALID_INPUT');
  assert.equal((await run({ ...baseEnv(root), 'INPUT_INGEST-URL': 'https://u:p@ingest.example.test/' })).error?.code, 'INVALID_INPUT');
  assert.equal((await run({ ...baseEnv(root), INPUT_PATHS: '../**/*.xml' })).error?.code, 'INVALID_INPUT');
  assert.equal((await run({ ...baseEnv(root), 'INPUT_MAX-FILES': '101' })).error?.code, 'INVALID_INPUT');
  assert.equal((await run({ ...baseEnv(root), GITHUB_WORKSPACE: 'relative' })).error?.code, 'WORKSPACE');
  const bad = await run({ ...baseEnv(root), GITHUB_SHA: 'not-a-sha' });
  assert.equal(bad.error?.code, 'INVALID_PAYLOAD');
  assert.match(bad.error!.message, /meta\.sha/);
  assert.equal(calls.length, 0);
});

test('no matching reports is not an error and sends nothing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fh-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: Call[] = [];
  const outcome = await runUpload({ env: baseEnv(root), fetch: fakeFetch(202, calls), log: () => {}, now: NOW });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.files, []);
  assert.equal(calls.length, 0);
});

test('the action entry exits 0 on a failed upload unless fail-on-error is true', () => {
  const main = fileURLToPath(new URL('./main.ts', import.meta.url));
  const env = { PATH: process.env['PATH'] ?? '', 'INPUT_INGEST-URL': 'not a url' };
  const soft = spawnSync(process.execPath, [main], { env, encoding: 'utf8' });
  assert.equal(soft.status, 0);
  assert.match(soft.stdout, /^::warning::flakehound upload failed \(INVALID_INPUT\)/);
  const hard = spawnSync(process.execPath, [main], { env: { ...env, 'INPUT_FAIL-ON-ERROR': 'true' }, encoding: 'utf8' });
  assert.equal(hard.status, 1);
  assert.match(hard.stdout, /^::error::/);
});
