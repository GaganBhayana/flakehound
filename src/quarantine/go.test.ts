import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { EditResult } from './note.ts';
import { quarantineGoTest, unquarantineGoTest } from './go.ts';

const FIXTURES = new URL('../../test/fixtures/quarantine/', import.meta.url);
const SOURCE = readFileSync(new URL('db_test.go.txt', FIXTURES), 'utf8');
const EXPECTED = readFileSync(new URL('db_test.quarantined.go.txt', FIXTURES), 'utf8');
const MARK = { until: '2027-01-31', issue: 42 };
const NAMES = ['TestConnect', 'TestTimeout'];

function text(result: EditResult): string {
  assert.ok(result.ok, JSON.stringify(result));
  return result.text;
}

function code(result: EditResult): string {
  return result.ok ? 'ok' : result.code;
}

describe('quarantineGoTest', () => {
  for (const [label, lineBreak] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
    it(`applies and reverts the fixture byte for byte (${label})`, () => {
      const original = SOURCE.replaceAll('\n', lineBreak);
      const quarantined = NAMES.reduce((current, name) => text(quarantineGoTest(current, { name }, MARK)), original);
      assert.equal(quarantined, EXPECTED.replaceAll('\n', lineBreak));
      for (const order of [NAMES, NAMES.toReversed()]) {
        assert.equal(order.reduce((current, name) => text(unquarantineGoTest(current, { name })), quarantined), original);
      }
    });
  }

  it('uses the parameter name and reports the line of the func', () => {
    const result = quarantineGoTest(SOURCE, { name: 'TestTimeout' }, { until: '2027-03-01' });
    assert.equal(result.ok && result.line, 26);
    assert.match(text(result), /\{ \/\/ the deadline is too tight on CI\n\ttb\.Skip\("flakehound: quarantined until 2027-03-01"\)\n/);
  });

  it('does not find tests in comments, raw strings or helpers', () => {
    for (const name of ['TestInRawString', 'TestInComment', 'helper', 'TestMissing']) {
      assert.equal(code(quarantineGoTest(SOURCE, { name }, MARK)), 'not_found', name);
    }
  });

  it('leaves tests it cannot edit safely alone', () => {
    const cases: [string, string][] = [
      ['TestSkippedByHand', 'already_skipped'],
      ['TestInline', 'unsupported'],
      ['TestUnnamed', 'unsupported'],
      ['TestConnect/with_tls', 'unsupported'],
    ];
    for (const [name, expected] of cases) assert.equal(code(quarantineGoTest(SOURCE, { name }, MARK)), expected, name);
    const split = 'func TestSplit(\n\tt *testing.T,\n) {\n}\n';
    assert.equal(code(quarantineGoTest(split, { name: 'TestSplit' }, MARK)), 'unsupported');
    assert.equal(code(quarantineGoTest('func TestNoBody(t *testing.T) {', { name: 'TestNoBody' }, MARK)), 'unsupported');
  });

  it('does not quarantine a test twice', () => {
    const once = text(quarantineGoTest(SOURCE, { name: 'TestConnect' }, MARK));
    assert.equal(code(quarantineGoTest(once, { name: 'TestConnect' }, { until: '2027-06-01' })), 'already_quarantined');
  });

  it('handles a func on the last line with an empty body', () => {
    const source = 'package db\n\nfunc TestEmpty(t *testing.T) {\n}';
    const quarantined = text(quarantineGoTest(source, { name: 'TestEmpty' }, MARK));
    assert.equal(quarantined, 'package db\n\nfunc TestEmpty(t *testing.T) {\n\tt.Skip("flakehound: quarantined until 2027-01-31 (#42)")\n}');
    assert.equal(text(unquarantineGoTest(quarantined, { name: 'TestEmpty' })), source);
  });

  it('throws for an invalid target or mark', () => {
    assert.throws(() => quarantineGoTest(SOURCE, { name: '' }, MARK), RangeError);
    assert.throws(() => quarantineGoTest(SOURCE, { name: 'TestConnect' }, { until: '2027-01-31', issue: 0 }), RangeError);
  });
});

describe('unquarantineGoTest', () => {
  it('leaves a skip written by hand, or a moved note, alone', () => {
    assert.equal(code(unquarantineGoTest(SOURCE, { name: 'TestSkippedByHand' })), 'not_quarantined');
    assert.equal(code(unquarantineGoTest(SOURCE, { name: 'TestConnect' })), 'not_quarantined');
    const moved = 'func TestMoved(t *testing.T) {\n\tt.Parallel()\n\tt.Skip("flakehound: quarantined until 2027-01-31")\n}\n';
    assert.equal(code(unquarantineGoTest(moved, { name: 'TestMoved' })), 'not_quarantined');
    const otherParam = 'func TestOther(t *testing.T) {\n\tother.Skip("flakehound: quarantined until 2027-01-31")\n}\n';
    assert.equal(code(unquarantineGoTest(otherParam, { name: 'TestOther' })), 'not_quarantined');
  });

  it('reports a test that is not there', () => {
    assert.equal(code(unquarantineGoTest(SOURCE, { name: 'TestMissing' })), 'not_found');
  });
});
