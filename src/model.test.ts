import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normaliseJunit } from './junit/normalise.ts';
import {
  MAX_ATTEMPT,
  MAX_REPORTS,
  MAX_REPORT_LENGTH,
  MAX_UPLOAD_LENGTH,
  parseRunMeta,
  parseUpload,
  toObservations,
  type PayloadError,
  type Validated,
} from './model.ts';

const SHA = 'a'.repeat(40);
const meta = {
  repo: 'octo-org/web-app',
  workflow: 'CI',
  job: 'test',
  runId: 9_876_543_210,
  attempt: 2,
  sha: SHA,
  branch: '123/merge',
  os: 'Linux',
  startedAt: '2026-12-02T09:40:00+05:30',
};
const jest = readFileSync(new URL('../test/fixtures/junit/jest.xml', import.meta.url), 'utf8');

function errors<T>(result: Validated<T>): readonly PayloadError[] {
  if (result.ok) assert.fail('expected validation errors');
  return result.errors;
}

const paths = <T>(result: Validated<T>) => errors(result).map((e) => e.path);

describe('parseRunMeta', () => {
  it('accepts GitHub run metadata and normalises os, sha and time', () => {
    const result = parseRunMeta({ ...meta, sha: 'ABCDEF'.padEnd(40, '0') });
    assert.ok(result.ok);
    assert.deepEqual(result.value, {
      ...meta,
      sha: 'abcdef'.padEnd(40, '0'),
      os: 'linux',
      startedAt: '2026-12-02T04:10:00.000Z',
    });
  });

  it('accepts SHA-256 commits, macOS and Windows runners and fractional seconds', () => {
    const result = parseRunMeta({ ...meta, sha: 'f'.repeat(64), os: 'macOS', startedAt: '2026-12-02T04:10:00.123456Z' });
    assert.ok(result.ok);
    assert.equal(result.value.os, 'macos');
    assert.equal(result.value.startedAt, '2026-12-02T04:10:00.123Z');
    const windows = parseRunMeta({ ...meta, os: 'Windows' });
    assert.ok(windows.ok);
    assert.equal(windows.value.os, 'windows');
  });

  it('applies negative offsets, leap days and early years exactly', () => {
    const at = (startedAt: string) => {
      const result = parseRunMeta({ ...meta, startedAt });
      assert.ok(result.ok, startedAt);
      return result.value.startedAt;
    };
    assert.equal(at('2026-12-01T23:30:00-08:00'), '2026-12-02T07:30:00.000Z');
    assert.equal(at('2028-02-29T00:00:00Z'), '2028-02-29T00:00:00.000Z');
    assert.equal(at('0099-01-01T00:00:00.5Z'), '0099-01-01T00:00:00.500Z');
    assert.deepEqual(paths(parseRunMeta({ ...meta, startedAt: '2027-02-29T00:00:00Z' })), ['meta.startedAt']);
  });

  it('accepts the first and last instants with a four-digit UTC year', () => {
    const first = parseRunMeta({ ...meta, startedAt: '0000-01-01T01:00:00+01:00' });
    assert.ok(first.ok);
    assert.equal(first.value.startedAt, '0000-01-01T00:00:00.000Z');
    const last = parseRunMeta({ ...meta, startedAt: '9999-12-31T23:59:59.999Z' });
    assert.ok(last.ok);
    assert.equal(last.value.startedAt, '9999-12-31T23:59:59.999Z');
  });

  it('names line separators and bidi controls in the message, and still allows emoji with joiners', () => {
    assert.deepEqual(errors(parseRunMeta({ ...meta, branch: 'a\u202Eb' })), [
      { path: 'meta.branch', message: 'must not contain line separators or bidi controls' },
    ]);
    assert.ok(parseRunMeta({ ...meta, workflow: '\u{1F469}\u200D\u{1F4BB} CI' }).ok);
  });

  it('drops unknown keys so newer uploaders still work', () => {
    const result = parseRunMeta({ ...meta, runnerName: 'gh-hosted-12' });
    assert.ok(result.ok);
    assert.equal('runnerName' in result.value, false);
  });

  it('reports every invalid field with its path', () => {
    const result = parseRunMeta({
      repo: 'no-slash',
      workflow: '',
      job: 'x'.repeat(256),
      runId: 0,
      attempt: MAX_ATTEMPT + 1,
      sha: 'abc123',
      branch: 'main\u0000',
      os: 'solaris',
      startedAt: '2026-12-02 09:40',
    });
    assert.deepEqual(errors(result), [
      { path: 'meta.repo', message: 'must be owner/name' },
      { path: 'meta.workflow', message: 'must be a non-empty string' },
      { path: 'meta.job', message: 'must be at most 255 characters' },
      { path: 'meta.branch', message: 'must not contain control characters' },
      { path: 'meta.runId', message: 'must be a positive integer' },
      { path: 'meta.attempt', message: 'must be an integer from 1 to 100' },
      { path: 'meta.sha', message: 'must be a 40- or 64-character hex commit SHA' },
      { path: 'meta.os', message: 'must be one of linux, macos, windows' },
      { path: 'meta.startedAt', message: 'must be an ISO 8601 time with a time zone' },
    ]);
  });

  const invalid: Array<[string, Record<string, unknown>, string]> = [
    ['a missing field', { ...meta, job: undefined }, 'meta.job'],
    ['a numeric string run id', { ...meta, runId: '42' }, 'meta.runId'],
    ['a fractional attempt', { ...meta, attempt: 1.5 }, 'meta.attempt'],
    ['attempt 0', { ...meta, attempt: 0 }, 'meta.attempt'],
    ['an unsafe run id', { ...meta, runId: 2 ** 53 }, 'meta.runId'],
    ['a 41-char sha', { ...meta, sha: 'a'.repeat(41) }, 'meta.sha'],
    ['a non-hex sha', { ...meta, sha: 'g'.repeat(40) }, 'meta.sha'],
    ['a repo named ..', { ...meta, repo: 'octo/..' }, 'meta.repo'],
    ['a repo with an extra segment', { ...meta, repo: 'octo/web/app' }, 'meta.repo'],
    ['an owner starting with a hyphen', { ...meta, repo: '-octo/web' }, 'meta.repo'],
    ['a time without a zone', { ...meta, startedAt: '2026-12-02T04:10:00' }, 'meta.startedAt'],
    ['an impossible date', { ...meta, startedAt: '2026-13-45T04:10:00Z' }, 'meta.startedAt'],
    ['February 30, which Date.parse would roll over', { ...meta, startedAt: '2026-02-30T00:00:00Z' }, 'meta.startedAt'],
    ['hour 24', { ...meta, startedAt: '2026-12-02T24:00:00Z' }, 'meta.startedAt'],
    ['an offset with 60 minutes', { ...meta, startedAt: '2026-12-02T04:10:00+05:60' }, 'meta.startedAt'],
    ['a blank branch', { ...meta, branch: '   ' }, 'meta.branch'],
    ['a newline in the workflow', { ...meta, workflow: 'CI\nfake' }, 'meta.workflow'],
    ['a non-string os', { ...meta, os: 1 }, 'meta.os'],
    ['a bidi override in the branch', { ...meta, branch: 'fix/\u202Etxt.exe' }, 'meta.branch'],
    ['a bidi isolate in the job', { ...meta, job: 'test\u2067x' }, 'meta.job'],
    ['a line separator in the job', { ...meta, job: 'test\u2028fake' }, 'meta.job'],
    ['a paragraph separator in the workflow', { ...meta, workflow: 'CI\u2029fake' }, 'meta.workflow'],
    ['a time before year 0 once the offset is applied', { ...meta, startedAt: '0000-01-01T00:00:00+01:00' }, 'meta.startedAt'],
    ['a time after year 9999 once the offset is applied', { ...meta, startedAt: '9999-12-31T23:30:00-01:00' }, 'meta.startedAt'],
  ];
  for (const [name, value, path] of invalid) {
    it(`rejects ${name}`, () => {
      assert.deepEqual(paths(parseRunMeta(value)), [path]);
    });
  }

  it('rejects non-objects', () => {
    for (const value of [null, undefined, 'meta', 42, [meta]]) {
      assert.deepEqual(errors(parseRunMeta(value)), [{ path: 'meta', message: 'must be an object' }]);
    }
  });
});

describe('parseUpload', () => {
  const report = { name: 'reports/junit.xml', xml: jest };

  it('accepts metadata with reports', () => {
    const result = parseUpload({ meta, reports: [report, { name: 'reports/e2e.xml', xml: '<testsuites/>' }] });
    assert.ok(result.ok);
    assert.equal(result.value.meta.os, 'linux');
    assert.deepEqual(result.value.reports.map((r) => r.name), ['reports/junit.xml', 'reports/e2e.xml']);
  });

  it('reports meta and report problems together', () => {
    const result = parseUpload({
      meta: { ...meta, sha: 'nope' },
      reports: [report, { name: '', xml: jest }, { name: 'b.xml', xml: '  ' }, 'c.xml'],
    });
    assert.deepEqual(paths(result), ['meta.sha', 'reports[1].name', 'reports[2].xml', 'reports[3]']);
  });

  it('rejects a report name with a bidi control', () => {
    assert.deepEqual(paths(parseUpload({ meta, reports: [{ name: 'a\u202Elmx.exe', xml: '<x/>' }] })), ['reports[0].name']);
  });

  it('requires 1 to MAX_REPORTS reports', () => {
    for (const reports of [undefined, [], 'x', Array.from({ length: MAX_REPORTS + 1 }, () => report)]) {
      assert.deepEqual(paths(parseUpload({ meta, reports })), ['reports']);
    }
    assert.ok(parseUpload({ meta, reports: Array.from({ length: MAX_REPORTS }, () => report) }).ok);
  });

  it('caps the size of one report and of the whole upload', () => {
    const big = 'x'.repeat(MAX_REPORT_LENGTH);
    assert.ok(parseUpload({ meta, reports: [{ name: 'a.xml', xml: big }] }).ok);
    assert.deepEqual(errors(parseUpload({ meta, reports: [{ name: 'a.xml', xml: `${big}x` }] })), [
      { path: 'reports[0].xml', message: `must be at most ${MAX_REPORT_LENGTH} characters` },
    ]);
    const count = MAX_UPLOAD_LENGTH / MAX_REPORT_LENGTH + 1;
    const reports = Array.from({ length: count }, (_, i) => ({ name: `r${i}.xml`, xml: big }));
    assert.deepEqual(paths(parseUpload({ meta, reports })), ['reports']);
  });

  it('rejects a payload that is not an object', () => {
    assert.deepEqual(errors(parseUpload('[]')), [{ path: '', message: 'payload must be an object' }]);
  });
});

describe('toObservations', () => {
  it('pairs each normalised result with the run metadata', () => {
    const upload = parseUpload({ meta, reports: [{ name: 'junit.xml', xml: jest }] });
    assert.ok(upload.ok);
    const parsed = normaliseJunit(upload.value.reports[0]?.xml ?? '');
    assert.ok(parsed.ok);
    const observations = toObservations(upload.value.meta, parsed.results);
    assert.equal(observations.length, parsed.results.length);
    assert.ok(observations.length > 0);
    assert.ok(observations.every((o, i) => o.meta === upload.value.meta && o.result === parsed.results[i]));
  });

  it('returns an empty list for no results', () => {
    const result = parseRunMeta(meta);
    assert.ok(result.ok);
    assert.deepEqual(toObservations(result.value, []), []);
  });
});
