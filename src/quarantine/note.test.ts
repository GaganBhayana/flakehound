import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkTarget, NOTE_PATTERN, parseQuarantineNote, quarantineNote } from './note.ts';

describe('quarantineNote', () => {
  it('writes the date and the tracking issue', () => {
    assert.equal(quarantineNote({ until: '2027-01-31', issue: 42 }), 'flakehound: quarantined until 2027-01-31 (#42)');
    assert.equal(quarantineNote({ until: '2028-02-29' }), 'flakehound: quarantined until 2028-02-29');
  });

  it('throws for a date that is not a real YYYY-MM-DD day', () => {
    for (const until of ['2027-02-29', '2027-13-01', '2027-1-31', '27-01-31', '', '2027-01-31T00:00:00Z', '2027-01-31\n// x', 20270131]) {
      assert.throws(() => quarantineNote({ until: until as string }), RangeError, String(until));
    }
  });

  it('throws for an issue that is not a whole number from 1', () => {
    for (const issue of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '7' as unknown as number]) {
      assert.throws(() => quarantineNote({ until: '2027-01-31', issue }), RangeError, String(issue));
    }
  });
});

describe('parseQuarantineNote', () => {
  it('reads back what quarantineNote writes', () => {
    for (const mark of [{ until: '2027-01-31', issue: 42 }, { until: '2027-12-01' }]) {
      assert.deepEqual(parseQuarantineNote(`  // ${quarantineNote(mark)}`), mark);
    }
  });

  it('returns undefined for other text', () => {
    assert.equal(parseQuarantineNote('// quarantined until 2027-01-31'), undefined);
    assert.equal(parseQuarantineNote(''), undefined);
    assert.equal(NOTE_PATTERN.test('flakehound: quarantined until 2027-01-31 (#0)'), true, 'the issue part is optional, so the date still matches');
    assert.deepEqual(parseQuarantineNote('flakehound: quarantined until 2027-01-31 (#0)'), { until: '2027-01-31' });
  });

  it('returns undefined for a note quarantineNote would refuse to write', () => {
    for (const note of [
      'flakehound: quarantined until 2027-02-30 (#4)',
      'flakehound: quarantined until 2027-13-01',
      'flakehound: quarantined until 2027-01-31 (#99999999999999999999)',
      'flakehound: quarantined until 2027-01-311',
    ]) {
      assert.equal(parseQuarantineNote(note), undefined, note);
    }
  });
});

describe('checkTarget', () => {
  it('throws for an empty name or a bad line', () => {
    assert.throws(() => checkTarget({ name: '' }), RangeError);
    assert.throws(() => checkTarget({ name: 7 as unknown as string }), RangeError);
    for (const line of [0, -1, 1.5, Number.NaN]) assert.throws(() => checkTarget({ name: 'a', line }), RangeError);
    assert.equal(checkTarget({ name: 'a', line: 3 }), 3);
  });
});
