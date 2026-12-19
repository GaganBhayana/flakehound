import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { quarantineLanguage, quarantineTest, unquarantineTest } from './index.ts';

const MARK = { until: '2027-01-31' };

describe('quarantineTest', () => {
  it('picks the editor from the file name', () => {
    const cases: [string, string | undefined][] = [
      ['src/a.test.ts', 'javascript'],
      ['src/a.spec.mjs', 'javascript'],
      ['web/App.test.tsx', 'javascript'],
      ['lib/b.cts', 'javascript'],
      ['db/db_test.go', 'go'],
      ['db/db.go', undefined],
      ['tests/test_db.py', 'python'],
      ['tests/conftest.pyc', undefined],
      ['a.test.ts.txt', undefined],
    ];
    for (const [path, language] of cases) assert.equal(quarantineLanguage(path), language, path);
  });

  it('edits and reverts through the matching editor', () => {
    const js = "test('a', () => {});\n";
    const quarantined = quarantineTest('a.test.js', js, { name: 'a' }, MARK);
    assert.ok(quarantined.ok);
    assert.deepEqual(unquarantineTest('a.test.js', quarantined.text, { name: 'a' }), { ok: true, text: js, line: 2 });
    const go = 'func TestA(t *testing.T) {\n}\n';
    const goQuarantined = quarantineTest('a_test.go', go, { name: 'TestA' }, MARK);
    assert.ok(goQuarantined.ok);
    assert.deepEqual(unquarantineTest('a_test.go', goQuarantined.text, { name: 'TestA' }), { ok: true, text: go, line: 1 });
    const py = 'import pytest\n\ndef test_a():\n    pass\n';
    const pyQuarantined = quarantineTest('tests/test_a.py', py, { name: 'test_a' }, MARK);
    assert.ok(pyQuarantined.ok);
    assert.deepEqual(unquarantineTest('tests/test_a.py', pyQuarantined.text, { name: 'test_a' }), { ok: true, text: py, line: 4 });
  });

  it('returns unsupported for other languages', () => {
    for (const result of [quarantineTest('tests/test_db.rb', 'def test_a\nend\n', { name: 'test_a' }, MARK), unquarantineTest('README.md', '', { name: 'a' })]) {
      assert.equal(result.ok ? 'ok' : result.code, 'unsupported');
    }
  });
});
