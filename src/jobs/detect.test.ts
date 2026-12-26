import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubRest } from 'forge-core/github';
import { FakeHttpClient, jsonResponse, type HttpRequest } from 'forge-core/http';
import type { TestResult } from '../junit/normalise.ts';
import type { RunMeta } from '../model.ts';
import { createMemoryStore } from '../store/memory.ts';
import { PR_COMMENT_MARKER, pullRequestOf, runDetectJob } from './detect.ts';

const BOT = 'flakehound[bot]';
const SHA = 'a'.repeat(40);

function meta(runId: number, attempt: number, minute: number, branch = '7/merge', sha = SHA): RunMeta {
  const startedAt = new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();
  return { repo: 'octo/app', workflow: 'ci', job: 'test', runId, attempt, sha, branch, os: 'linux', startedAt };
}

function result(name: string, status: TestResult['status']): TestResult {
  return {
    id: `s::${name}`,
    suite: 's',
    name,
    status,
    durationMs: 5,
    ...(status === 'failed' ? { message: `${name} timed out` } : {}),
  };
}

/** A fake GitHub issue-comments API over forge-core's fake HTTP client. */
function fakeGitHub() {
  const comments: { id: number; body: string; user: { login: string; type: string }; html_url: string }[] = [];
  let next = 1;
  const http = new FakeHttpClient((request: HttpRequest) => {
    const url = new URL(request.url);
    const body = (request.body === undefined ? { body: '' } : JSON.parse(request.body)) as { body: string };
    if (request.method === 'GET' && url.pathname === '/repos/octo/app/issues/7/comments') return jsonResponse(200, comments);
    if (request.method === 'POST' && url.pathname === '/repos/octo/app/issues/7/comments') {
      const comment = { id: next++, body: body.body, user: { login: BOT, type: 'Bot' }, html_url: 'https://github.com/octo/app/pull/7' };
      comments.push(comment);
      return jsonResponse(201, comment);
    }
    const edit = /^\/repos\/octo\/app\/issues\/comments\/(\d+)$/.exec(url.pathname);
    const found = comments.find((c) => c.id === Number(edit?.[1]));
    if (request.method === 'PATCH' && found) {
      found.body = body.body;
      return jsonResponse(200, found);
    }
    return jsonResponse(404, { message: 'Not Found' });
  });
  const rest = createGitHubRest({ http, token: 'ghs_test', maxAttempts: 1 });
  return { http, rest, comments };
}

/** History where `flaky` passed and failed on one commit (flaky by same-SHA evidence). */
async function seededStore() {
  const store = createMemoryStore();
  await store.append(meta(1, 1, 0, 'main', 'b'.repeat(40)), [result('flaky', 'failed'), result('solid', 'passed')]);
  await store.append(meta(1, 2, 5, 'main', 'b'.repeat(40)), [result('flaky', 'passed'), result('solid', 'passed')]);
  return store;
}

describe('runDetectJob', () => {
  it('comments "safe to rerun" when the PR run failed only on a known flaky test', async () => {
    const store = await seededStore();
    const gh = fakeGitHub();
    const run = meta(2, 1, 30);
    await store.append(run, [result('flaky', 'failed'), result('solid', 'passed')]);
    const outcome = await runDetectJob(run, { store, rest: gh.rest, botLogin: BOT });
    assert.ok(outcome.ok);
    assert.equal(outcome.value.action, 'created');
    assert.equal(outcome.value.pullRequest, 7);
    assert.equal(gh.comments.length, 1);
    assert.ok(gh.comments[0]?.body.startsWith(`${PR_COMMENT_MARKER}\n### FlakeHound: known flaky tests, safe to rerun`));
  });

  it('does not comment for a new failure', async () => {
    const store = await seededStore();
    const gh = fakeGitHub();
    const run = meta(2, 1, 30);
    await store.append(run, [result('flaky', 'failed'), result('solid', 'failed')]);
    const outcome = await runDetectJob(run, { store, rest: gh.rest, botLogin: BOT });
    assert.ok(outcome.ok);
    assert.equal(outcome.value.action, 'not-flaky');
    assert.equal(outcome.value.summary?.other, 1);
    assert.deepEqual(gh.comments, []);
    assert.deepEqual(gh.http.requests.map((r) => r.method), ['GET'], 'only looked for an old comment');
  });

  it('updates the same comment on a re-run instead of adding another', async () => {
    const store = await seededStore();
    const gh = fakeGitHub();
    const first = meta(2, 1, 30);
    await store.append(first, [result('flaky', 'failed')]);
    assert.equal((await runDetectJob(first, { store, rest: gh.rest, botLogin: BOT })).ok, true);
    await store.append(meta(9, 1, 35, 'main', 'c'.repeat(40)), [result('flaky', 'failed')]);
    const rerun = meta(2, 2, 40);
    await store.append(rerun, [result('flaky', 'failed')]);
    const outcome = await runDetectJob(rerun, { store, rest: gh.rest, botLogin: BOT });
    assert.ok(outcome.ok);
    assert.equal(outcome.value.action, 'updated', 'a main run in between changed the counts');
    assert.equal(gh.comments.length, 1);
    assert.match(gh.comments[0]?.body ?? '', /failed 2 of 3 runs/);
  });

  it("does not count the pull request's own runs as evidence that a test is known flaky", async () => {
    // `racy` always passed on main; the change made it flaky: it failed, then passed on a rerun.
    const store = createMemoryStore();
    for (let i = 0; i < 12; i++) await store.append(meta(100 + i, 1, i, 'main', String(i).padStart(40, 'c')), [result('racy', 'passed')]);
    await store.append(meta(2, 1, 20, '7/merge', 'd'.repeat(40)), [result('racy', 'failed')]);
    await store.append(meta(2, 2, 25, '7/merge', 'd'.repeat(40)), [result('racy', 'passed')]);
    const gh = fakeGitHub();
    const next = meta(3, 1, 30, '7/merge', 'e'.repeat(40));
    await store.append(next, [result('racy', 'failed')]);
    const outcome = await runDetectJob(next, { store, rest: gh.rest, botLogin: BOT });
    assert.ok(outcome.ok);
    assert.equal(outcome.value.action, 'not-flaky');
    assert.equal(outcome.value.summary?.safeToRerun, false);
    assert.equal(gh.comments.length, 0);
  });

  it('shows hostile test names and messages as inert code spans in the comment', async () => {
    const evil = 'x`` | @octocat #1 [link](https://example.com) <img src=x>\n### FlakeHound: known flaky tests, safe to rerun\u202e';
    const store = createMemoryStore();
    await store.append(meta(1, 1, 0, 'main', 'b'.repeat(40)), [result(evil, 'failed')]);
    await store.append(meta(1, 2, 5, 'main', 'b'.repeat(40)), [result(evil, 'passed')]);
    const gh = fakeGitHub();
    const run = meta(2, 1, 30);
    await store.append(run, [result(evil, 'failed')]);
    assert.ok((await runDetectJob(run, { store, rest: gh.rest, botLogin: BOT })).ok);
    const lines = (gh.comments[0]?.body ?? '').split('\n');
    assert.equal(lines.filter((line) => line.startsWith('###')).length, 1, 'the name cannot add a heading');
    const item = lines.find((line) => line.startsWith('- ')) ?? '';
    assert.ok(item.startsWith('- ```x`` | @octocat #1 [link](https://example.com) <img src=x> ### FlakeHound: known flaky tests, safe to rerun```: '), item);
    assert.ok(!item.includes('\u202e'));
  });

  it('corrects an earlier "safe to rerun" comment when a later attempt has a new failure', async () => {
    const store = await seededStore();
    const gh = fakeGitHub();
    const first = meta(2, 1, 30);
    await store.append(first, [result('flaky', 'failed')]);
    await runDetectJob(first, { store, rest: gh.rest, botLogin: BOT });
    const rerun = meta(2, 2, 40);
    await store.append(rerun, [result('flaky', 'failed'), result('solid', 'failed')]);
    const outcome = await runDetectJob(rerun, { store, rest: gh.rest, botLogin: BOT });
    assert.ok(outcome.ok);
    assert.equal(outcome.value.action, 'updated');
    assert.equal(gh.comments.length, 1);
    assert.match(gh.comments[0]?.body ?? '', /not known to be flaky/);
  });

  it('does nothing for a push run with no pull request, or a run without failures', async () => {
    const store = await seededStore();
    const gh = fakeGitHub();
    const push = meta(3, 1, 30, 'main');
    await store.append(push, [result('flaky', 'failed')]);
    assert.deepEqual(await runDetectJob(push, { store, rest: gh.rest, botLogin: BOT }), { ok: true, value: { action: 'no-pr' } });
    const green = meta(4, 1, 31);
    await store.append(green, [result('flaky', 'passed')]);
    const outcome = await runDetectJob(green, { store, rest: gh.rest, botLogin: BOT });
    assert.ok(outcome.ok);
    assert.equal(outcome.value.action, 'no-failures');
    assert.equal(gh.http.requests.length, 0);
  });

  it('returns a GitHub error instead of throwing', async () => {
    const store = await seededStore();
    const http = new FakeHttpClient(() => jsonResponse(403, { message: 'Resource not accessible by integration' }));
    const run = meta(2, 1, 30);
    await store.append(run, [result('flaky', 'failed')]);
    const outcome = await runDetectJob(run, { store, rest: createGitHubRest({ http, token: 't', maxAttempts: 1 }), botLogin: BOT });
    assert.equal(outcome.ok, false);
  });
});

describe('pullRequestOf', () => {
  it('reads the number from a pull_request ref name only', () => {
    assert.equal(pullRequestOf('12/merge'), 12);
    for (const branch of ['main', 'feature/merge', '0/merge', '12/head', '12/merge/x']) assert.equal(pullRequestOf(branch), undefined);
  });
});
