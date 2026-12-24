import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quarantineTest, unquarantineTest } from './index.ts';
import { addToQuarantineList, MAX_NODE_ID_LENGTH, pytestNodeId, removeFromQuarantineList } from './list.ts';
import { MAX_SOURCE_LENGTH, type EditResult } from './note.ts';

const MARK = { until: '2027-01-31', issue: 42 };
const ID = 'tests/test_db.py::TestPool::test_retry';
const ENTRY = `${ID}  # flakehound: quarantined until 2027-01-31 (#42)`;

function text(result: EditResult): string {
  assert.ok(result.ok, JSON.stringify(result));
  return result.text;
}

function code(result: EditResult): string {
  return result.ok ? 'ok' : result.code;
}

describe('addToQuarantineList', () => {
  const cases: [string, string, string][] = [
    ['an empty list', '', `${ENTRY}\n`],
    ['a list with only a BOM', '\uFEFF', `\uFEFF${ENTRY}\n`],
    ['a list with comments and a hand entry', '# skipped by hand\n\ntests/test_a.py::test_a\n', `# skipped by hand\n\ntests/test_a.py::test_a\n${ENTRY}\n`],
    ['a CRLF list', 'a.py::t  # slow\r\n', `a.py::t  # slow\r\n${ENTRY}\r\n`],
    ['a list without a final line break', 'a.py::t', `a.py::t\n${ENTRY}`],
    ['a CRLF list without a final line break', 'a.py::t\r\nb.py::t', `a.py::t\r\nb.py::t\r\n${ENTRY}`],
    ['a BOM list without a final line break', '\uFEFFa.py::t', `\uFEFFa.py::t\n${ENTRY}`],
    ['a list ending with a lone CR', 'a.py::t\r', `a.py::t\r\r\n${ENTRY}`],
    ['a list ending with a lone CR after LF lines', 'a.py::t\nb.py::t\r', `a.py::t\nb.py::t\r\r\n${ENTRY}`],
  ];
  for (const [label, list, expected] of cases) {
    it(`adds and removes an entry byte for byte in ${label}`, () => {
      const added = addToQuarantineList(list, ID, MARK);
      assert.equal(text(added), expected);
      assert.equal(added.ok && added.line, expected.replace(/^\uFEFF/, '').split(/\r?\n/).indexOf(ENTRY) + 1);
      const removed = removeFromQuarantineList(expected, ID);
      assert.equal(text(removed), list);
      assert.equal(removed.ok && removed.line, added.ok && added.line);
    });
  }

  it('adds several entries and removes them in any order', () => {
    const ids = [ID, 'tests/test_a.py::test_a[1]', 'tests/test_a.py::test_a[2]', 'test_b.py::test_b'];
    const original = '# quarantine list\r\n';
    const full = ids.reduce((list, id) => text(addToQuarantineList(list, id, { until: '2027-02-01' })), original);
    assert.equal(full.split('\r\n').length, ids.length + 2);
    for (const order of [ids, ids.toReversed(), [2, 0, 3, 1].map((i) => ids[i] ?? '')]) {
      assert.equal(order.reduce((list, id) => text(removeFromQuarantineList(list, id)), full), original);
    }
  });

  it('writes the note without an issue when there is none', () => {
    assert.equal(text(addToQuarantineList('', 'test_a.py::test_a', { until: '2027-03-01' })), 'test_a.py::test_a  # flakehound: quarantined until 2027-03-01\n');
  });

  it('refuses a node id that is already on the list', () => {
    const ours = text(addToQuarantineList('', ID, MARK));
    const again = addToQuarantineList(ours, ID, { until: '2027-06-01' });
    assert.equal(code(again), 'already_quarantined');
    assert.deepEqual(!again.ok && again.lines, [1]);
    const byHand = `# list\n  ${ID}   # flaky on CI, see #12\n`;
    const handResult = addToQuarantineList(byHand, ID, MARK);
    assert.equal(code(handResult), 'already_skipped');
    assert.deepEqual(!handResult.ok && handResult.lines, [2]);
    assert.equal(code(addToQuarantineList(`${ID}\n`, ID, MARK)), 'already_skipped');
  });

  it('refuses a parametrised case whose test is already listed, but not the other way round', () => {
    const list = text(addToQuarantineList('', 'test_x.py::test_x', MARK));
    const covered = addToQuarantineList(list, 'test_x.py::test_x[1]', MARK);
    assert.equal(code(covered), 'already_quarantined');
    assert.match(!covered.ok ? covered.message : '', /as "test_x\.py::test_x" on line 1/);
    for (const id of ['test_x.py::test_x[::1]', 'test_x.py::test_x[a::b]', 'test_x.py::test_x[x[1]]']) {
      assert.equal(code(addToQuarantineList(list, id, MARK)), 'already_quarantined', id);
    }
    const inClass = text(addToQuarantineList('', 'tests/[x]/test_x.py::TestX::test_x', MARK));
    assert.equal(code(addToQuarantineList(inClass, 'tests/[x]/test_x.py::TestX::test_x[::1]', MARK)), 'already_quarantined');
    const cases = text(addToQuarantineList('', 'test_x.py::test_x[1]', MARK));
    assert.ok(addToQuarantineList(cases, 'test_x.py::test_x[2]', MARK).ok);
    assert.ok(addToQuarantineList(cases, 'test_x.py::test_x', MARK).ok);
  });

  it('refuses node ids the list cannot hold', () => {
    const ids = [
      'test_a.py::test_a\nb.py::test_b',
      'test_a.py::test_a\r',
      'test_a.py::test_a[a#b]',
      'test_a.py::test_a[\u2028]',
      'test_a.py::test_a[\x85]',
      'test_a.py::test_a[\t]',
      'test_a.py::test_a[\0]',
      ' test_a.py::test_a',
      'test_a.py::test_a\u00a0',
      'test_a',
      'TestA::test_a',
      'test_a.txt::test_a',
      'test_a.py::',
      'test_a.py::::test_a',
      `test_a.py::test_${'a'.repeat(MAX_NODE_ID_LENGTH)}`,
    ];
    for (const id of ids) {
      assert.equal(code(addToQuarantineList('', id, MARK)), 'unsupported', JSON.stringify(id));
      assert.equal(code(removeFromQuarantineList(`${id}\n`, id)), 'unsupported', JSON.stringify(id));
    }
    assert.ok(addToQuarantineList('', 'tests/test_a.py::test_a[a b-c::d]', MARK).ok);
    assert.ok(addToQuarantineList('', 'tests/test_a.py::test_a[a::::b]', MARK).ok);
    assert.ok(addToQuarantineList('', 'tests/test_a.py::test_a[::]', MARK).ok);
  });

  it('throws for an empty node id or an invalid mark', () => {
    assert.throws(() => addToQuarantineList('', '', MARK), RangeError);
    assert.throws(() => removeFromQuarantineList('', ''), RangeError);
    assert.throws(() => addToQuarantineList('', ID, { until: '2027-02-30' }), RangeError);
    assert.throws(() => addToQuarantineList('', ID, { until: '2027-01-31', issue: 0 }), RangeError);
  });

  it('refuses a list longer than the editors read', () => {
    const long = '#'.repeat(MAX_SOURCE_LENGTH + 1);
    assert.equal(code(addToQuarantineList(long, ID, MARK)), 'unsupported');
    assert.equal(code(removeFromQuarantineList(long, ID)), 'unsupported');
  });
});

describe('removeFromQuarantineList', () => {
  it('leaves entries written by hand alone', () => {
    const lists = [
      `${ID}\n`,
      `${ID}  # slow on CI\n`,
      `${ID} # flakehound: quarantined until 2027-01-31 (#42)\n`,
      `${ID}  # flakehound: quarantined until 2027-01-31 (#42) and more\n`,
      `${ID}  # flakehound: quarantined until 2027-02-30\n`,
      `${ID}  # flakehound: quarantined until 2027-01-31 \n`,
      `# ${ENTRY}\n`,
    ];
    for (const list of lists) assert.equal(code(removeFromQuarantineList(list, ID)), 'not_quarantined', JSON.stringify(list));
    const missing = removeFromQuarantineList('other.py::test_a\n', ID);
    assert.equal(code(missing), 'not_quarantined');
    assert.match(!missing.ok ? missing.message : '', /is not on the list/);
  });

  it('removes only FlakeHound\'s line when a hand entry names the same test', () => {
    const list = `${ID}  # slow on CI\n${ENTRY}\nb.py::test_b\n`;
    const removed = removeFromQuarantineList(list, ID);
    assert.equal(text(removed), `${ID}  # slow on CI\nb.py::test_b\n`);
    assert.equal(removed.ok && removed.line, 2);
  });

  it('does not match another test whose id starts the same', () => {
    const list = `${ID}_slow  # flakehound: quarantined until 2027-01-31 (#42)\n${ID}[1]  # flakehound: quarantined until 2027-01-31 (#42)\n`;
    assert.equal(code(removeFromQuarantineList(list, ID)), 'not_quarantined');
  });

  it('is ambiguous when FlakeHound\'s line appears twice', () => {
    const twice = removeFromQuarantineList(`${ENTRY}\n# moved\n${ENTRY}\n`, ID);
    assert.equal(code(twice), 'ambiguous');
    assert.deepEqual(!twice.ok && twice.lines, [1, 3]);
  });

  it('removes a first line that holds a BOM, keeping the BOM', () => {
    assert.equal(text(removeFromQuarantineList(`\uFEFF${ENTRY}\r\na.py::t\r\n`, ID)), '\uFEFFa.py::t\r\n');
    assert.equal(text(removeFromQuarantineList(`\uFEFF${ENTRY}`, ID)), '\uFEFF');
  });
});

describe('pytestNodeId', () => {
  it('joins the path and the test name as pytest writes node ids', () => {
    assert.equal(pytestNodeId('tests/test_db.py', 'TestPool::test_retry'), ID);
    assert.equal(pytestNodeId('./tests\\test_db.py', 'test_x[1]'), 'tests/test_db.py::test_x[1]');
    assert.equal(pytestNodeId('tests/test_db.py', ID), ID);
  });
});

describe('quarantineTest with the list', () => {
  it('tells callers to use the list for a pytest file without import pytest', () => {
    const path = 'tests/test_plain.py';
    const source = 'def test_a():\n    assert True\n';
    const refused = quarantineTest(path, source, { name: 'test_a' }, MARK);
    assert.equal(code(refused), 'use_list');
    const list = text(addToQuarantineList('', pytestNodeId(path, 'test_a'), MARK));
    assert.equal(list, 'tests/test_plain.py::test_a  # flakehound: quarantined until 2027-01-31 (#42)\n');
    assert.equal(code(unquarantineTest(path, source, { name: 'test_a' })), 'use_list');
    assert.equal(text(removeFromQuarantineList(list, pytestNodeId(path, 'test_a'))), '');
  });
});

describe('the conftest.py snippet in docs/quarantine.md', () => {
  const python = spawnSync('python3', ['--version']);
  const skip = python.error === undefined && python.status === 0 ? false : 'python3 is not installed';

  it('skips the tests on a list written by addToQuarantineList', { skip }, () => {
    const docs = readFileSync(new URL('../../docs/quarantine.md', import.meta.url), 'utf8');
    const snippet = /```python\n([\s\S]*?)```/.exec(docs)?.[1];
    assert.ok(snippet, 'docs/quarantine.md has a python block');
    const listed = ['tests/test_param.py::test_host', ID, 'tests/test_param.py::test_n[1]', 'tests/[x]/test_b.py::test_b'];
    const hand = '\uFEFF# quarantine list\r\n\r\ntests/test_slow.py::test_report  # skipped by hand, see #17\r\n';
    const list = listed.reduce((before, id) => text(addToQuarantineList(before, id, MARK)), hand);
    const reason = 'flakehound: quarantined until 2027-01-31 (#42)';
    const skipped = {
      'tests/test_param.py::test_host[::1]': reason,
      'tests/test_param.py::test_host[127.0.0.1]': reason,
      'tests/test_param.py::test_host[a b]': reason,
      'tests/test_param.py::test_host[x[1]]': reason,
      [ID]: reason,
      'tests/test_param.py::test_n[1]': reason,
      'tests/[x]/test_b.py::test_b[1]': reason,
      'tests/test_slow.py::test_report': 'skipped by hand, see #17',
    };
    const ran = ['tests/test_param.py::test_n[2]', 'tests/test_db.py::TestPool::test_other', 'tests/test_param.py::test_hosts', 'tests/test_db.py::TestPool'];
    const dir = mkdtempSync(join(tmpdir(), 'flakehound-conftest-'));
    try {
      writeFileSync(join(dir, 'conftest.py'), snippet);
      writeFileSync(join(dir, 'quarantine.txt'), list);
      const driver = fileURLToPath(new URL('../../test/fixtures/quarantine/run_conftest.py', import.meta.url));
      const run = spawnSync('python3', ['-I', '-B', driver, dir], { input: JSON.stringify([...Object.keys(skipped), ...ran]), encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(run.stdout), skipped);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
