import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_TEXT_LENGTH, normaliseJunit, type TestResult } from '../junit/normalise.ts';
import { DEFAULT_MAX_FRAMES, failureSignature, MAX_SIGNATURE_MESSAGE_LENGTH, normaliseFailureText, type FailureSignature } from './signature.ts';

const FIXTURES = new URL('../../test/fixtures/junit/', import.meta.url);

function failuresIn(framework: string): readonly TestResult[] {
  const result = normaliseJunit(readFileSync(new URL(`${framework}.xml`, FIXTURES), 'utf8'));
  if (!result.ok) assert.fail(JSON.stringify(result.error));
  return result.results.filter((r) => r.status === 'failed' || r.status === 'error');
}

const sig = (message: string | undefined, stack: string | undefined): FailureSignature =>
  failureSignature({ ...(message === undefined ? {} : { message }), ...(stack === undefined ? {} : { stack }) });

test('normaliseFailureText replaces run-specific values with placeholders', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['timeout after 100ms', 'timeout after <n>ms'],
    ['expected: <2> but was: <1>', 'expected: <<n>> but was: <<n>>'],
    ['expected 0.5 to be 2', 'expected <n> to be <n>'],
    ['self = <Foo object at 0x7f3a2c1d5e50>', 'self = <Foo object at <hex>>'],
    ['com.acme.Widget@1b6d3586 was not equal', 'com.acme.Widget@<hex> was not equal'],
    ['row 5f1d7a9c3e2b4a6d8c0e1f2a not found', 'row <hex> not found'],
    ['job 3f2504e0-4f89-11d3-9a0c-0305e82c3301 failed', 'job <uuid> failed'],
    ['at 2026-12-14T04:10:57.123Z and 2026-11-28 09:40:01+05:30', 'at <time> and <time>'],
    ['started 04:10:57.5, ended Mon, 14 Dec 2026 04:11:02 GMT', 'started <time>, ended <time> <time> GMT'],
    ['Mon Dec 14 2026 04:10:57 GMT+0000', '<time> <time> GMT+<n>'],
    ['connect ECONNREFUSED 127.0.0.1:54321', 'connect ECONNREFUSED <ip>:<port>'],
    ['http://localhost:3000/api and [::1]:8080', 'http://localhost:<port>/api and <ip>:<port>'],
    ['could not bind to port 5432', 'could not bind to port <port>'],
    ['ENOENT: /tmp/jest_x8a/out.json', 'ENOENT: <tmp>'],
    ['open /private/var/folders/q1/abc/T/run-4/db: busy', 'open <tmp> busy'],
    ['wrote /home/runner/work/_temp/9b1c/report.txt', 'wrote <tmp>'],
    [String.raw`C:\Users\runneradmin\AppData\Local\Temp\vitest-12\a.txt locked`, '<tmp> locked'],
    ['cannot read /home/runner/work/widgets/widgets/src/a.ts', 'cannot read src/a.ts'],
    [String.raw`cannot read D:\a\widgets\widgets\src\a.ts`, String.raw`cannot read src\a.ts`],
    ['TS2345 in test_2 with utf8 and e2e', 'TS2345 in test_2 with utf8 and e2e'],
    ['assert items[a:b] == items[c:d] and s[:2]', 'assert items[a:b] == items[c:d] and s[:<n>]'],
    ['dial [fe80::1%eth0]:443 failed', 'dial <ip>:<port> failed'],
    ['  many\n\n  lines\t here ', 'many lines here'],
  ];
  for (const [input, expected] of cases) assert.equal(normaliseFailureText(input), expected, input);
});

test('normaliseFailureText removes rootDir in either slash style', () => {
  assert.equal(normaliseFailureText('read /srv/ci/app/src/a.ts failed', '/srv/ci/app/'), 'read src/a.ts failed');
  assert.equal(normaliseFailureText(String.raw`read C:\build\app\src\a.ts`, 'C:/build/app'), String.raw`read src\a.ts`);
});

test('two runs of the same Jest failure share a signature', () => {
  const run = (port: number, tmp: string, root: string, line: number) =>
    sig(
      `Error: connect ECONNREFUSED 127.0.0.1:${port}`,
      [
        `Error: connect ECONNREFUSED 127.0.0.1:${port} while writing /tmp/${tmp}/cache.json`,
        `    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)`,
        `    at Client.connect (${root}/src/db/client.ts:${line}:11)`,
        `    at Object.<anonymous> (${root}/src/db/client.test.ts:${line + 30}:5)`,
        `    at Promise.then.completed (${root}/node_modules/jest-circus/build/utils.js:298:28)`,
      ].join('\n'),
    );
  const a = run(54321, 'jest_a1b2', '/home/runner/work/widgets/widgets', 40);
  const b = run(60123, 'jest_zz99', '/Users/runner/work/widgets/widgets', 42);
  const c = run(1234, 'x', 'D:\\a\\widgets\\widgets', 40);
  assert.equal(a.key, b.key);
  assert.equal(a.key, c.key);
  assert.match(a.key, /^[0-9a-f]{16}$/);
  assert.equal(a.message, 'Error: connect ECONNREFUSED <ip>:<port>');
  assert.deepEqual(a.frames, ['src/db/client.ts in Client.connect', 'src/db/client.test.ts in Object.<anonymous>']);
});

test('two runs of the same pytest, JVM and Go failure share a signature', () => {
  const py = (addr: string) =>
    sig('AssertionError: assert 3 == 4', `self = <tests.test_x.T object at ${addr}>\n\ntests/test_x.py:14: AssertionError`);
  assert.equal(py('0x7f3a2c1d5e50').key, py('0x10a4be2f0').key);

  const jvm = (hash: string, line: number) =>
    sig(
      `expected: <Widget@${hash}> but was: <null>`,
      `org.opentest4j.AssertionFailedError: expected: <Widget@${hash}>\n\tat org.junit.jupiter.api.AssertionUtils.fail(AssertionUtils.java:55)\n\tat com.acme.WidgetTest.loads(WidgetTest.java:${line})\n\tat java.base/java.lang.reflect.Method.invoke(Method.java:580)`,
    );
  const j1 = jvm('1b6d3586', 21);
  assert.equal(j1.key, jvm('4554617c', 25).key);
  assert.deepEqual(j1.frames, ['WidgetTest.java in com.acme.WidgetTest.loads']);

  const go = (ms: number) =>
    sig('Failed', `=== RUN   TestCache\n    cache_test.go:31: lookup took ${ms}ms, want < 50ms\n--- FAIL: TestCache (0.0${ms % 10}s)\n`);
  assert.equal(go(73).key, go(91).key);
  assert.equal(go(73).message, 'lookup took <n>ms, want < <n>ms');
  assert.deepEqual(go(73).frames, ['cache_test.go']);
});

test('Go testify failures are told apart by the Error value, not the Error Trace line', () => {
  const testify = (line: number, error: readonly string[]) =>
    sig(
      'Failed',
      [
        '=== RUN   TestCache',
        `    cache_test.go:${line}: `,
        `        \tError Trace:\t/home/runner/work/w/w/cache_test.go:${line}`,
        `        \t            \t/home/runner/work/w/w/helpers_test.go:${line + 100}`,
        `        \tError:      \t${error[0]}`,
        ...error.slice(1).map((text) => `        \t            \t${text}`),
        '        \tTest:       \tTestCache',
        '        \tMessages:   \tcache hit',
        '--- FAIL: TestCache (0.00s)',
      ].join('\n'),
    );
  const equal = testify(12, ['Not equal: ', 'expected: "a"', 'actual  : "b"']);
  const noError = testify(30, ['Received unexpected error:', 'open config.yaml: no such file or directory']);
  assert.equal(equal.message, 'Error: Not equal: expected: "a" actual : "b"');
  assert.equal(noError.message, 'Error: Received unexpected error: open config.yaml: no such file or directory');
  assert.notEqual(equal.key, noError.key);
  assert.equal(equal.key, testify(14, ['Not equal: ', 'expected: "a"', 'actual  : "b"']).key, 'a moved line keeps the signature');
});

test('different failures get different signatures', () => {
  const base = sig('Error: timeout', '    at wait (src/a.test.ts:3:4)');
  assert.notEqual(base.key, sig('Error: not found', '    at wait (src/a.test.ts:3:4)').key, 'other message');
  assert.notEqual(base.key, sig('Error: timeout', '    at wait (src/b.test.ts:3:4)').key, 'other file');
  assert.notEqual(base.key, sig('Error: timeout', '    at poll (src/a.test.ts:3:4)').key, 'other function');
  assert.notEqual(base.key, sig('Error: timeout', '').key, 'no frames');
  // Numbers glued to words are part of the failure, not run noise.
  assert.notEqual(sig('error TS2345', '').key, sig('error TS2322', '').key);
});

test('line and column changes keep the signature; frames from dependencies and the runtime are skipped', () => {
  const stack = (line: number) =>
    [
      `    at processTicksAndRejections (node:internal/process/task_queues:95:5)`,
      `    at file:///home/runner/work/w/w/src/sum.test.ts:${line}:${line + 1}`,
      `    at async Promise.all (index 0)`,
      `    at Runner.run (/home/runner/work/w/w/node_modules/.pnpm/vitest@3.0.0/node_modules/vitest/dist/x.js:9:9)`,
      `    at /usr/lib/node/lib.js:1:1`,
      `    at eval (eval at <anonymous> (src/sum.test.ts:1:1), <anonymous>:1:1)`,
    ].join('\n');
  const a = sig('AssertionError: expected 1 to be 2', stack(10));
  assert.equal(a.key, sig('AssertionError: expected 3 to be 2', stack(99)).key);
  assert.deepEqual(a.frames, ['src/sum.test.ts']);
});

test('keeps the first maxFrames in-repo frames, innermost first, without repeating recursion', () => {
  const stack = ['    at f (src/a.ts:1:1)', '    at f (src/a.ts:2:1)', '    at g (src/b.ts:1:1)', '    at h (src/c.ts:1:1)', '    at i (src/d.ts:1:1)'].join('\n');
  assert.equal(DEFAULT_MAX_FRAMES, 3);
  assert.deepEqual(failureSignature({ stack }).frames, ['src/a.ts in f', 'src/b.ts in g', 'src/c.ts in h']);
  assert.deepEqual(failureSignature({ stack }, { maxFrames: 1 }).frames, ['src/a.ts in f']);
  assert.deepEqual(failureSignature({ stack }, { maxFrames: 0 }).frames, []);
  for (const maxFrames of [-1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() => failureSignature({ stack }, { maxFrames }), RangeError);
  }
});

test('Python tracebacks are read innermost first', () => {
  const stack = [
    'Traceback (most recent call last):',
    '  File "/home/runner/work/w/w/tests/test_api.py", line 12, in test_get',
    '    body = client.get(url)',
    '  File "/home/runner/work/w/w/app/client.py", line 40, in get',
    '    return self._session.get(url, timeout=3)',
    '  File "/opt/hostedtoolcache/Python/3.12.7/x64/lib/python3.12/site-packages/requests/sessions.py", line 602, in get',
    'requests.exceptions.ReadTimeout: read timed out. (read timeout=3)',
  ].join('\n');
  const s = failureSignature({ stack });
  assert.deepEqual(s.frames, ['app/client.py in get', 'tests/test_api.py in test_get']);
  assert.equal(s.message, 'requests.exceptions.ReadTimeout: read timed out. (read timeout=<n>)');
});

test('pytest long and short tracebacks are read innermost first', () => {
  const short = [
    'tests/test_cfg.py:5: in test_load',
    '    load_config("x")',
    'app/config.py:12: in load_config',
    '    return parse(read(name))',
    'app/io.py:3: in read',
    '    raise KeyError(name)',
    "E   KeyError: 'x'",
  ].join('\n');
  assert.deepEqual(failureSignature({ message: "KeyError: 'x'", stack: short }, { maxFrames: 2 }).frames, ['app/io.py in read', 'app/config.py in load_config']);
  const long = [
    'def test_load():',
    '>       load_config("x")',
    '',
    'tests/test_cfg.py:5: ',
    '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _',
    '',
    '    def read(name):',
    '>       raise KeyError(name)',
    "E       KeyError: 'x'",
    '',
    'app/io.py:3: KeyError',
  ].join('\n');
  assert.deepEqual(failureSignature({ message: "KeyError: 'x'", stack: long }).frames, ['app/io.py', 'tests/test_cfg.py']);
});

test('Gradle and JVM test-framework frames are skipped', () => {
  const stack = [
    'java.lang.AssertionError: boom',
    '\tat org.junit.Assert.fail(Assert.java:89)',
    '\tat com.acme.WidgetTest.loads(WidgetTest.java:21)',
    '\tat java.base/jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)',
    '\tat org.spockframework.runtime.model.MethodInfo.invoke(MethodInfo.java:156)',
    '\tat io.kotest.engine.test.TestInvocationInterceptor.intercept(TestInvocationInterceptor.kt:40)',
    '\tat org.codehaus.groovy.reflection.CachedMethod.invoke(CachedMethod.java:107)',
    '\tat jdk.proxy1/jdk.proxy1.$Proxy2.stop(Unknown Source)',
    '\tat worker.org.gradle.process.internal.worker.GradleWorkerMain.run(GradleWorkerMain.java:69)',
    '\tat worker.org.gradle.process.internal.worker.GradleWorkerMain.main(GradleWorkerMain.java:74)',
  ].join('\n');
  assert.deepEqual(sig('boom', stack).frames, ['WidgetTest.java in com.acme.WidgetTest.loads']);
});

test('Ruby, Vitest and rootDir frames', () => {
  const ruby = sig('boom', "./spec/models/widget_spec.rb:12:in 'block (2 levels) in <top (required)>'");
  assert.deepEqual(ruby.frames, ['spec/models/widget_spec.rb in block (<n> levels) in <top (required)>']);
  assert.deepEqual(sig('x', ' ❯ src/math.test.ts:9:22').frames, ['src/math.test.ts']);
  assert.deepEqual(sig('x', ' ❯ divide src/math.test.ts:9:22').frames, ['src/math.test.ts in divide']);
  const own = failureSignature({ message: 'x', stack: '    at run (/srv/ci/app/lib/run.js:4:2)' }, { rootDir: '/srv/ci/app' });
  assert.deepEqual(own.frames, ['lib/run.js in run']);
  assert.deepEqual(sig('x', '    at run (/srv/ci/app/lib/run.js:4:2)').frames, [], 'absolute paths outside the checkout are not in the repo');
  assert.throws(() => failureSignature({}, { rootDir: 'relative/dir' }), RangeError);
});

test('a generic or missing message is taken from the stack', () => {
  assert.equal(sig(undefined, 'Error: boom 42\n    at x (src/a.ts:1:1)').message, 'Error: boom <n>');
  assert.equal(sig('Failed', '=== RUN   TestX\n--- FAIL: TestX (0.00s)\nunexpected EOF').message, 'unexpected EOF');
  assert.equal(sig('Failed', '').message, 'Failed', 'keeps a generic message when the stack has nothing better');
  const empty = sig(undefined, undefined);
  assert.deepEqual([empty.message, empty.frames], ['', []]);
});

test('signatures of the framework fixtures', () => {
  const seen = (framework: string) => failuresIn(framework).map((r) => [r.name, failureSignature(r).message, failureSignature(r).frames]);
  assert.deepEqual(seen('jest'), [['math divides by zero', 'Error: expect(received).toThrow()', ['src/math.test.js in Object.toThrow']]]);
  assert.deepEqual(seen('vitest'), [['math > divides', 'expected <n> to be <n> // Object.is equality', ['src/math.test.ts']]]);
  assert.deepEqual(seen('pytest'), [
    ['test_by_zero', 'ZeroDivisionError: division by zero', ['tests/test_math.py']],
    ['test_param[1-2]', `failed on setup with "fixture 'db' not found"`, ['tests/test_math.py']],
  ]);
  assert.deepEqual(seen('gotestsum'), [['TestDivide/by_zero', 'expected an error, got nil', ['math_test.go']]]);
  assert.deepEqual(seen('surefire'), [
    ['divides', 'expected: <<n>> but was: <<n>>', ['MathTest.java in com.acme.widgets.MathTest.divides']],
    ['connects', 'Connection refused', ['MathTest.java in com.acme.widgets.MathTest.connects']],
  ]);
  assert.deepEqual(seen('rspec'), [
    [
      'Widget rejects a blank name',
      'expected `#<Widget id: nil, name: "">.valid?` to be falsey, got true',
      ['spec/models/widget_spec.rb in block (<n> levels) in <top (required)>'],
    ],
  ]);
});

test('long messages are cut', () => {
  const s = sig('word '.repeat(400), '');
  assert.equal(s.message.length, MAX_SIGNATURE_MESSAGE_LENGTH);
  assert.ok(s.message.endsWith('…'));
});

test('hostile input stays fast', () => {
  const n = MAX_TEXT_LENGTH;
  const inputs = [
    'a.'.repeat(n / 2),
    '1:'.repeat(n / 2),
    '1.'.repeat(n / 2),
    '0x'.repeat(n / 2),
    'a'.repeat(n),
    '9'.repeat(n),
    'f'.repeat(n - 1) + 'g',
    '/tmp/'.repeat(n / 5),
    '/__w/a/'.repeat(n / 7),
    'C:\\Users\\'.repeat(n / 9),
    '@'.repeat(n),
    '[:'.repeat(n / 2),
    'at ('.repeat(n / 4),
    'at '.repeat(n / 3) + ')',
    'File "'.repeat(n / 6),
    ('x'.repeat(n - 10) + '.ts:1:in '),
    'Mon, 1 Jan '.repeat(n / 11),
    '2026-12-14T'.repeat(n / 11),
    'localhost:'.repeat(n / 10),
    'port '.repeat(n / 5),
    '[::%'.repeat(n / 4),
    '[a:b:'.repeat(n / 5),
    '[' + ':'.repeat(n - 1),
    '\tError Trace:\t' + '\n\t \tError:\t'.repeat(n / 10),
  ];
  for (const input of inputs) {
    const lines = Array.from({ length: 4 }, () => input).join('\n');
    const start = performance.now();
    failureSignature({ message: input, stack: lines });
    normaliseFailureText(lines);
    const ms = performance.now() - start;
    assert.ok(ms < 500, `${JSON.stringify(input.slice(0, 20))} took ${ms.toFixed(0)}ms`);
  }
});
