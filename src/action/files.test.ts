import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectReports, globToRegExp, patternProblem } from './files.ts';

const LIMITS = { maxFiles: 100, maxBytes: 1_000_000, maxFileBytes: 100_000, maxNameLength: 500 };

test('globToRegExp matches ** across folders, * and ? within one', () => {
  const re = globToRegExp('**/junit*.xml');
  assert.ok(re.test('junit.xml'));
  assert.ok(re.test('a/b/junit-unit.xml'));
  assert.ok(!re.test('a/junit/x.xml'));
  assert.ok(globToRegExp('reports/TEST-?.xml').test('reports/TEST-a.xml'));
  assert.ok(!globToRegExp('reports/*.xml').test('reports/x/y.xml'));
  assert.ok(globToRegExp('out/**').test('out/a/b.xml'));
  assert.ok(!globToRegExp('a+b(.xml').test('aab(.xml'));
});

test('patternProblem refuses paths that could leave the workspace', () => {
  assert.equal(patternProblem('**/junit*.xml'), undefined);
  for (const bad of ['/etc/*.xml', '../x.xml', 'a/../../x.xml', 'C:/x.xml', 'a\\b.xml', '!x.xml', '', './x.xml']) {
    assert.ok(patternProblem(bad), bad);
  }
});

test('collectReports finds files, skips symlinks and ignored folders, applies caps', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fh-collect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = await mkdtemp(join(tmpdir(), 'fh-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'junit-secret.xml'), '<secret/>');
  await mkdir(join(root, 'a'), { recursive: true });
  await mkdir(join(root, 'node_modules/x'), { recursive: true });
  await writeFile(join(root, 'a/junit-1.xml'), '<testsuite/>');
  await writeFile(join(root, 'a/junit-2.xml'), '<testsuite name="two"/>');
  await writeFile(join(root, 'node_modules/x/junit.xml'), '<testsuite/>');
  await writeFile(join(root, 'junit-big.xml'), 'x'.repeat(200));
  await writeFile(join(root, 'junit-latin1.xml'), Buffer.from([0x3c, 0xe9, 0x3e]));
  await symlink(join(outside, 'junit-secret.xml'), join(root, 'junit-link.xml'));
  await symlink(outside, join(root, 'linked'));

  const all = await collectReports(root, ['**/junit*.xml'], { ...LIMITS, maxFileBytes: 100 });
  assert.deepEqual(all.files.map((f) => f.path), ['a/junit-1.xml', 'a/junit-2.xml']);
  assert.deepEqual(
    [...all.skipped].sort((x, y) => x.path.localeCompare(y.path)),
    [
      { path: 'junit-big.xml', reason: 'too-large' },
      { path: 'junit-latin1.xml', reason: 'not-utf8' },
      { path: 'junit-link.xml', reason: 'symlink' },
    ],
  );
  assert.ok(all.files.every((f) => !f.xml.includes('secret')));

  const capped = await collectReports(root, ['a/*.xml'], { ...LIMITS, maxFiles: 1 });
  assert.deepEqual(capped.files.map((f) => f.path), ['a/junit-1.xml']);
  assert.deepEqual(capped.skipped, [{ path: 'a/junit-2.xml', reason: 'max-files' }]);

  const bytes = await collectReports(root, ['a/*.xml'], { ...LIMITS, maxBytes: 15 });
  assert.deepEqual(bytes.files.map((f) => f.path), ['a/junit-1.xml']);
  assert.deepEqual(bytes.skipped, [{ path: 'a/junit-2.xml', reason: 'max-bytes' }]);
});
