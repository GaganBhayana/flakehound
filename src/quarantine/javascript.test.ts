import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_SOURCE_LENGTH, type EditResult, type EditTarget } from './note.ts';
import { quarantineJsTest, unquarantineJsTest } from './javascript.ts';

const FIXTURES = new URL('../../test/fixtures/quarantine/', import.meta.url);
const read = (name: string): string => readFileSync(new URL(name, FIXTURES), 'utf8');
const MARK = { until: '2027-01-31', issue: 42 };

function text(result: EditResult): string {
  assert.ok(result.ok, JSON.stringify(result));
  return result.text;
}

function quarantineAll(source: string, targets: readonly EditTarget[]): string {
  return targets.reduce((current, target) => text(quarantineJsTest(current, target, MARK)), source);
}

const JEST = [{ name: 'loads a user', line: 30 }, { name: 'retries */ after a timeout' }];
const VITEST = [{ name: 'sorts ${rows} by id' }, { name: 'counts ünïcödé and emoji 🙂' }];

describe('quarantineJsTest on fixtures', () => {
  for (const [source, expected, targets] of [
    ['jest.test.js.txt', 'jest.quarantined.js.txt', JEST],
    ['vitest.test.ts.txt', 'vitest.quarantined.ts.txt', VITEST],
  ] as const) {
    it(`applies and reverts ${source} byte for byte`, () => {
      const original = read(source);
      const quarantined = quarantineAll(original, targets);
      assert.equal(quarantined, read(expected));
      // Revert in either order: line numbers are not needed once names are unique again.
      for (const order of [targets, targets.toReversed()]) {
        const reverted = order.reduce((current, { name }) => text(unquarantineJsTest(current, { name })), quarantined);
        assert.equal(reverted, original);
      }
    });

    it(`keeps CRLF line breaks in ${source}`, () => {
      const original = read(source).replaceAll('\n', '\r\n');
      const quarantined = quarantineAll(original, targets);
      assert.equal(quarantined, read(expected).replaceAll('\n', '\r\n'));
      const reverted = targets.reduce((current, { name }) => text(unquarantineJsTest(current, { name })), quarantined);
      assert.equal(reverted, original);
    });
  }

  it('reports the line of the test in the input', () => {
    const result = quarantineJsTest(read('jest.test.js.txt'), { name: 'retries */ after a timeout' }, MARK);
    assert.equal(result.ok && result.line, 16);
  });

  it('puts the note above a call whose arguments span lines, with the decoded name', () => {
    const source = read('jest.test.js.txt');
    const quarantined = text(quarantineJsTest(source, { name: `handles "quotes", 'apostrophes' and \\ backslashes` }, MARK));
    assert.match(quarantined, /\n {2}\/\/ flakehound: quarantined until 2027-01-31 \(#42\)\n {2}test\.skip\(\n {4}'handles/);
    assert.equal(text(unquarantineJsTest(quarantined, { name: `handles "quotes", 'apostrophes' and \\ backslashes` })), source);
  });
});

describe('quarantineJsTest failures', () => {
  const jest = read('jest.test.js.txt');

  it('does not find tests in comments, strings, regular expressions or templates', () => {
    for (const name of ['in a block comment', 'in a regex', 'in a string', 'in a template']) {
      const result = quarantineJsTest(jest, { name }, MARK);
      assert.equal(result.ok ? 'ok' : result.code, 'not_found', name);
    }
  });

  it('asks for a line when the name repeats, and says which lines', () => {
    const result = quarantineJsTest(jest, { name: 'loads a user' }, MARK);
    assert.deepEqual(result, { ok: false, code: 'ambiguous', message: '2 tests named "loads a user"; pass line', lines: [11, 30] });
    const wrongLine = quarantineJsTest(jest, { name: 'loads a user', line: 12 }, MARK);
    assert.deepEqual(wrongLine.ok ? undefined : [wrongLine.code, wrongLine.lines], ['not_found', [11, 30]]);
  });

  it('leaves skipped, focused and todo tests alone', () => {
    const cases: [string, string][] = [
      ['is focused', 'unsupported'],
      ['is skipped by hand', 'already_skipped'],
      ['is not written yet', 'already_skipped'],
    ];
    for (const [name, code] of cases) {
      const result = quarantineJsTest(jest, { name }, MARK);
      assert.equal(result.ok ? 'ok' : result.code, code, name);
    }
    const todo = quarantineJsTest("test.todo('later', () => {});\n", { name: 'later' }, MARK);
    assert.equal(todo.ok ? 'ok' : todo.code, 'already_skipped');
  });

  it('does not quarantine a test twice', () => {
    const once = text(quarantineJsTest(jest, { name: 'retries */ after a timeout' }, MARK));
    const twice = quarantineJsTest(once, { name: 'retries */ after a timeout' }, MARK);
    assert.equal(twice.ok ? 'ok' : twice.code, 'already_quarantined');
  });

  it('does not find parameterised tests or names that are not one literal', () => {
    const vitest = read('vitest.test.ts.txt');
    assert.equal(quarantineJsTest(vitest, { name: 'doubles %i' }, MARK).ok, false);
    const source = "test('a' + suffix, () => {});\ntest(`b${suffix}`, () => {});\ntest(name, () => {});\n";
    for (const name of ['a', 'b${suffix}', 'name']) assert.equal(quarantineJsTest(source, { name }, MARK).ok, false, name);
  });

  it('skips a test whose line starts inside template text', () => {
    const source = 'const s = `one\ntwo`; test(\'after template\', () => {});\n';
    const result = quarantineJsTest(source, { name: 'after template' }, MARK);
    assert.equal(result.ok ? 'ok' : result.code, 'not_found');
  });

  it('tells division from a regular expression', () => {
    const source = "const half = total / 2; test('after division', () => {});\nconst q = /'/; test('after regex', () => {});\n";
    for (const name of ['after division', 'after regex']) assert.equal(quarantineJsTest(source, { name }, MARK).ok, true, name);
  });

  it('decodes escapes in names, and the note never contains the name', () => {
    const source = "it('line\\nbreak \\u{1F642} \\x41 */ // ${x}', () => {});";
    const result = quarantineJsTest(source, { name: 'line\nbreak 🙂 A */ // ${x}' }, MARK);
    assert.equal(text(result), "// flakehound: quarantined until 2027-01-31 (#42)\nit.skip('line\\nbreak \\u{1F642} \\x41 */ // ${x}', () => {});");
  });

  it('uses the file’s line break for a last line without one', () => {
    const source = "a();\r\ntest('last', () => {})";
    assert.equal(text(quarantineJsTest(source, { name: 'last' }, MARK)), "a();\r\n// flakehound: quarantined until 2027-01-31 (#42)\r\ntest.skip('last', () => {})");
  });

  it('rejects a source over the size limit', () => {
    const result = quarantineJsTest(`test('x', () => {});\n${' '.repeat(MAX_SOURCE_LENGTH)}`, { name: 'x' }, MARK);
    assert.equal(result.ok ? 'ok' : result.code, 'unsupported');
  });

  it('throws for an invalid target or mark', () => {
    assert.throws(() => quarantineJsTest(jest, { name: '' }, MARK), RangeError);
    assert.throws(() => quarantineJsTest(jest, { name: 'x', line: 0 }, MARK), RangeError);
    assert.throws(() => quarantineJsTest(jest, { name: 'x' }, { until: '2027-02-30' }), RangeError);
  });
});

describe('unquarantineJsTest', () => {
  const jest = read('jest.test.js.txt');

  it('leaves tests without a FlakeHound note alone', () => {
    for (const name of ['is skipped by hand', 'retries */ after a timeout']) {
      const result = unquarantineJsTest(jest, { name });
      assert.equal(result.ok ? 'ok' : result.code, 'not_quarantined', name);
    }
    const byHand = "// flakehound: quarantined until 2027-01-31\nit('not skipped', () => {});\n";
    assert.equal(unquarantineJsTest(byHand, { name: 'not skipped' }).ok, false);
  });

  it('needs the note directly above the skipped test', () => {
    const moved = "// flakehound: quarantined until 2027-01-31\n\nit.skip('moved', () => {});\n";
    const result = unquarantineJsTest(moved, { name: 'moved' });
    assert.equal(result.ok ? 'ok' : result.code, 'not_quarantined');
  });

  it('picks one of several quarantined tests by line', () => {
    const both = quarantineAll(jest, [{ name: 'loads a user', line: 11 }, { name: 'loads a user', line: 31 }]);
    const result = unquarantineJsTest(both, { name: 'loads a user' });
    assert.deepEqual(result.ok ? undefined : [result.code, result.lines], ['ambiguous', [12, 32]]);
    const first = text(unquarantineJsTest(both, { name: 'loads a user', line: 12 }));
    assert.equal(text(unquarantineJsTest(first, { name: 'loads a user' })), jest);
  });

  it('never pairs a note with a test that shares its line', () => {
    const neighbours = "test.skip('hand', () => {}); test('b', () => {});\n";
    const shared = quarantineJsTest(neighbours, { name: 'b' }, MARK);
    assert.deepEqual(shared.ok ? 'ok' : [shared.code, shared.lines], ['unsupported', [1]]);
    // A note above a shared line was not written by FlakeHound, so the hand-written skip stays.
    const noted = `// ${'flakehound: quarantined until 2027-01-31'}\n${neighbours}`;
    const result = unquarantineJsTest(noted, { name: 'hand' });
    assert.equal(result.ok ? 'ok' : result.code, 'not_quarantined');
    const twoPlain = "  test('a', () => {}); it.each([1])('n %i', () => {});\n";
    assert.equal(quarantineJsTest(twoPlain, { name: 'a' }, MARK).ok, false, 'a test.each call counts as a neighbour too');
    const ownLines = "test('a', () => {\n}); test('b', () => {});\n";
    const b = text(quarantineJsTest(ownLines, { name: 'b' }, MARK));
    assert.equal(text(unquarantineJsTest(b, { name: 'b' })), ownLines, 'one test starting per line is fine');
  });

  it('keeps a leading BOM first in the file', () => {
    for (const lineBreak of ['\n', '\r\n']) {
      const source = `\uFEFFtest('first', () => {});${lineBreak}`;
      const quarantined = text(quarantineJsTest(source, { name: 'first' }, MARK));
      assert.equal(quarantined, `\uFEFF// flakehound: quarantined until 2027-01-31 (#42)${lineBreak}test.skip('first', () => {});${lineBreak}`);
      assert.equal(text(unquarantineJsTest(quarantined, { name: 'first' })), source);
    }
  });

  it('reports a name that is not there', () => {
    const result = unquarantineJsTest(jest, { name: 'missing' });
    assert.equal(result.ok ? 'ok' : result.code, 'not_found');
  });
});
