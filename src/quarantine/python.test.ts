import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { EditResult } from './note.ts';
import { quarantinePytestTest, unquarantinePytestTest } from './python.ts';

const FIXTURES = new URL('../../test/fixtures/quarantine/', import.meta.url);
const SOURCE = readFileSync(new URL('test_db.py.txt', FIXTURES), 'utf8');
const EXPECTED = readFileSync(new URL('test_db.quarantined.py.txt', FIXTURES), 'utf8');
const MARK = { until: '2027-01-31', issue: 42 };
const NAMES = ['test_connect', 'test_timeout[1]', 'tests/test_db.py::TestPool::test_retry', 'TestPool::TestNested::test_retry'];

function text(result: EditResult): string {
  assert.ok(result.ok, JSON.stringify(result));
  return result.text;
}

function code(result: EditResult): string {
  return result.ok ? 'ok' : result.code;
}

describe('quarantinePytestTest', () => {
  for (const [label, lineBreak] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
    it(`applies and reverts the fixture byte for byte (${label})`, () => {
      const original = SOURCE.replaceAll('\n', lineBreak);
      const quarantined = NAMES.reduce((current, name) => text(quarantinePytestTest(current, { name }, MARK)), original);
      assert.equal(quarantined, EXPECTED.replaceAll('\n', lineBreak));
      for (const order of [NAMES, NAMES.toReversed()]) {
        assert.equal(order.reduce((current, name) => text(unquarantinePytestTest(current, { name })), quarantined), original);
      }
    });
  }

  it('reports the line of the def, after its decorators', () => {
    const decorated = quarantinePytestTest(SOURCE, { name: 'test_timeout' }, MARK);
    assert.equal(decorated.ok && decorated.line, 23);
    const result = quarantinePytestTest(SOURCE, { name: 'test_connect' }, { until: '2027-03-01' });
    assert.equal(result.ok && result.line, 13);
    assert.match(text(result), /\n\n@pytest\.mark\.skip\(reason="flakehound: quarantined until 2027-03-01"\)\ndef test_connect\(\):\n/);
  });

  it('picks a method by its classes, or by line when the name repeats', () => {
    const repeated = quarantinePytestTest(SOURCE, { name: 'test_retry' }, MARK);
    assert.equal(code(repeated), 'ambiguous');
    assert.deepEqual(!repeated.ok && repeated.lines, [46, 50, 60]);
    const byLine = text(quarantinePytestTest(SOURCE, { name: 'test_retry', line: 60 }, MARK));
    assert.match(byLine, /\(unittest\.TestCase\):\n {4}@pytest\.mark\.skip\(reason="flakehound: quarantined until 2027-01-31 \(#42\)"\)\n {4}def test_retry/);
    assert.ok(quarantinePytestTest(SOURCE, { name: 'DbCase::test_retry' }, MARK).ok);
    assert.equal(code(quarantinePytestTest(SOURCE, { name: 'TestNested::test_retry' }, MARK)), 'not_found');
  });

  it('does not find names in comments, strings, brackets, helpers or uncollected classes', () => {
    for (const name of ['test_in_comment', 'test_in_docstring', 'test_in_string', 'test_inner', 'helper', 'Helpers::test_hidden', 'test_hidden', 'test_missing']) {
      assert.equal(code(quarantinePytestTest(SOURCE, { name }, MARK)), 'not_found', name);
    }
  });

  it('leaves tests skipped by hand alone', () => {
    for (const name of ['test_skipped_by_hand', 'test_skipped_on_windows']) {
      assert.equal(code(quarantinePytestTest(SOURCE, { name }, MARK)), 'already_skipped', name);
    }
  });

  it('does not quarantine a test twice', () => {
    const once = text(quarantinePytestTest(SOURCE, { name: 'test_connect' }, MARK));
    assert.equal(code(quarantinePytestTest(once, { name: 'test_connect' }, { until: '2027-06-01' })), 'already_quarantined');
  });

  it('refuses a file that does not import pytest at module level', () => {
    const cases = [
      'def test_a():\n    pass\n',
      'from pytest import mark\n\ndef test_a():\n    pass\n',
      'import pytest as pt\n\ndef test_a():\n    pass\n',
      'def setup():\n    import pytest\n\ndef test_a():\n    pass\n',
    ];
    for (const source of cases) {
      assert.equal(code(quarantinePytestTest(source, { name: 'test_a' }, MARK)), 'use_list', source);
      assert.equal(code(unquarantinePytestTest(source, { name: 'test_a' })), 'use_list', source);
    }
  });

  it('refuses a test above the import, where the decorator would raise NameError', () => {
    const source = 'def test_a():\n    pass\n\nimport pytest\n\nclass TestB:\n    def test_b(self):\n        pass\n';
    const refused = quarantinePytestTest(source, { name: 'test_a' }, MARK);
    assert.equal(code(refused), 'use_list');
    assert.match(!refused.ok ? refused.message : '', /import pytest` before it/);
    assert.equal(quarantinePytestTest(source, { name: 'TestB::test_b' }, MARK).ok, true);
  });

  it('reads a node id with a file part as the full path, so no classes means module level', () => {
    const source = 'import pytest\n\ndef test_create():\n    pass\n\nclass TestUser:\n    def test_create(self):\n        pass\n';
    for (const name of ['test_users.py::test_create', 'tests/test_users.py::test_create[1]']) {
      const result = quarantinePytestTest(source, { name }, MARK);
      assert.equal(result.ok && result.line, 3, name);
    }
    const method = quarantinePytestTest(source, { name: 'tests/test_users.py::TestUser::test_create' }, MARK);
    assert.equal(method.ok && method.line, 7);
    assert.equal(code(quarantinePytestTest(source, { name: 'test_create' }, MARK)), 'ambiguous');
    assert.equal(code(quarantinePytestTest(source, { name: 'test_users.py::TestOther::test_create' }, MARK)), 'not_found');
  });

  it('reads TestCase bases wrapped over several lines, ignoring strings and comments', () => {
    const wrapped = 'import pytest\nimport unittest\n\nclass DbCase(\n    unittest.TestCase,  # base\n):\n    def test_a(self):\n        pass\n';
    const quarantined = text(quarantinePytestTest(wrapped, { name: 'DbCase::test_a' }, MARK));
    assert.equal(text(unquarantinePytestTest(quarantined, { name: 'DbCase::test_a' })), wrapped);
    const notCase = 'import pytest\n\nclass Helper(\n    object,  # not a TestCase\n    doc="TestCase",\n):\n    def test_a(self):\n        pass\n';
    assert.equal(code(quarantinePytestTest(notCase, { name: 'test_a' }, MARK)), 'not_found');
  });

  it('reads TestCase bases past calls and type parameters', () => {
    const headers = ['class DbCase(mixin(1), unittest.TestCase):', 'class DbCase[T](unittest.TestCase):', 'class DbCase [T: (int, str)] (\n    unittest.TestCase,\n):'];
    for (const header of headers) {
      const source = `import pytest\nimport unittest\n\n${header}\n    def test_a(self):\n        pass\n`;
      const quarantined = text(quarantinePytestTest(source, { name: 'DbCase::test_a' }, MARK));
      assert.equal(text(unquarantinePytestTest(quarantined, { name: 'DbCase::test_a' })), source, header);
    }
    const notCase = ['class Helper[T: TestCase](object):', 'class Helper(object): base = TestCase'];
    for (const header of notCase) {
      const source = `import pytest\n\n${header}\n    def test_a(self):\n        pass\n`;
      assert.equal(code(quarantinePytestTest(source, { name: 'test_a' }, MARK)), 'not_found', header);
    }
  });

  it('reverts a def indented with a form feed', () => {
    const source = 'import pytest\n\n\fdef test_a():\n    pass\n';
    const quarantined = text(quarantinePytestTest(source, { name: 'test_a' }, MARK));
    assert.equal(quarantined, `import pytest\n\n\f@pytest.mark.skip(reason="flakehound: quarantined until 2027-01-31 (#42)")\n\fdef test_a():\n    pass\n`);
    assert.equal(text(unquarantinePytestTest(quarantined, { name: 'test_a' })), source);
  });

  it('stays linear on large files', () => {
    const cases = [
      `import pytest\n${'@pytest.mark.a\n'.repeat(120_000)}def test_a():\n    pass\n`,
      `import pytest\n${`${'@a\n'.repeat(50)}def test_b():\n    pass\n`.repeat(9_000)}`,
    ];
    for (const source of cases) {
      assert.ok(source.length < 2_000_000);
      const started = performance.now();
      const result = quarantinePytestTest(source, { name: 'test_a' }, MARK);
      if (result.ok) unquarantinePytestTest(result.text, { name: 'test_a' });
      assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`);
    }
  });

  it('keeps a byte order mark first and works on the last line', () => {
    const source = '\uFEFFimport pytest\ndef test_a(): pass';
    const quarantined = text(quarantinePytestTest(source, { name: 'test_a' }, { until: '2027-01-31' }));
    assert.equal(quarantined, '\uFEFFimport pytest\n@pytest.mark.skip(reason="flakehound: quarantined until 2027-01-31")\ndef test_a(): pass');
    assert.equal(text(unquarantinePytestTest(quarantined, { name: 'test_a' })), source);
  });

  it('does not read a line continued with a backslash as a new statement', () => {
    const source = 'import pytest\nx = 1 + \\\n    2\ndef test_a():\n    pass\n';
    const result = quarantinePytestTest(source, { name: 'test_a' }, MARK);
    assert.equal(result.ok && result.line, 4);
    const continued = 'import pytest\nx = 1 + \\\ndef test_b(): pass\n';
    assert.equal(code(quarantinePytestTest(continued, { name: 'test_b' }, MARK)), 'not_found');
  });

  it('throws for an invalid target or mark', () => {
    assert.throws(() => quarantinePytestTest(SOURCE, { name: '' }, MARK), RangeError);
    assert.throws(() => quarantinePytestTest(SOURCE, { name: 'test_connect' }, { until: '2027-02-30' }), RangeError);
  });
});

describe('unquarantinePytestTest', () => {
  it('leaves a skip written by hand, or a moved note, alone', () => {
    assert.equal(code(unquarantinePytestTest(SOURCE, { name: 'test_skipped_by_hand' })), 'not_quarantined');
    assert.equal(code(unquarantinePytestTest(SOURCE, { name: 'test_connect' })), 'not_quarantined');
    const note = '@pytest.mark.skip(reason="flakehound: quarantined until 2027-01-31")';
    const moved = `import pytest\n\n${note}\n@pytest.mark.timeout(5)\ndef test_a():\n    pass\n`;
    assert.equal(code(unquarantinePytestTest(moved, { name: 'test_a' })), 'not_quarantined');
    const commentBetween = `import pytest\n\n${note}\n# why\ndef test_a():\n    pass\n`;
    assert.equal(code(unquarantinePytestTest(commentBetween, { name: 'test_a' })), 'not_quarantined');
  });

  it('reports a test that is not there', () => {
    assert.equal(code(unquarantinePytestTest(SOURCE, { name: 'test_missing' })), 'not_found');
  });
});
