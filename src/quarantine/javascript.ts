import {
  checkTarget,
  indentAt,
  lineAt,
  lineBreakAt,
  lineStart,
  MAX_SOURCE_LENGTH,
  pickMatch,
  quarantineNote,
  type EditFailure,
  type EditResult,
  type EditTarget,
  type QuarantineMark,
} from './note.ts';
import { jsMask } from './scan.ts';

/** A `test(…)` or `it(…)` call whose first argument is a plain string. */
interface JsTest {
  readonly name: string;
  readonly line: number;
  /** Offset of `test`, `it` or `xit` … */
  readonly start: number;
  /** Offset just after its modifier chain (`.concurrent` …), where `.skip` goes. */
  readonly chainEnd: number;
  readonly kind: 'plain' | 'skipped' | 'quarantined' | 'other';
  readonly chain: string;
  /** Another test call starts on the same line, so the note line above would be shared. */
  readonly sharesLine: boolean;
}

const CALL = /(?<![\p{ID_Continue}$.])(xit|xtest|fit|it|test)((?:\.[\p{ID_Start}$][\p{ID_Continue}$]*)*)\s*\(\s*/gu;
const NOTE_LINE = /^[ \t]*\/\/ flakehound: quarantined until \d{4}-\d{2}-\d{2}(?: \(#[1-9]\d*\))?[ \t]*\r?$/;

/**
 * Quarantines a Jest or Vitest test: `test('name', …)` becomes `test.skip('name', …)` (also
 * `it` and `.concurrent`), with a `// flakehound: quarantined until YYYY-MM-DD (#issue)` line
 * above it at the same indent and with the file's line break. Only tests whose name is one
 * string literal are found, so `test.each` tables and computed names are `not_found`;
 * `test.only`, `fit`, `.failing` and other modifiers, and a test that starts on the same line
 * as another test call, are `unsupported`. A leading BOM stays first in the file.
 * {@link unquarantineJsTest} reverts the edit byte for byte. Throws a `RangeError` for an
 * invalid target or mark.
 */
export function quarantineJsTest(source: string, target: EditTarget, mark: QuarantineMark): EditResult {
  checkTarget(target);
  const note = quarantineNote(mark);
  const found = findTarget(source, target, () => true);
  if (!found.ok) return found;
  const { test } = found;
  if (test.kind === 'quarantined') return fail('already_quarantined', test, 'is already quarantined');
  if (test.kind === 'skipped') return fail('already_skipped', test, 'is already skipped');
  if (test.kind === 'other') return fail('unsupported', test, `uses ${test.chain}, which is not edited`);
  if (test.sharesLine) return fail('unsupported', test, 'starts on the same line as another test');
  const start = afterBom(source, lineStart(source, test.start));
  const text =
    source.slice(0, start) + indentAt(source, start) + '// ' + note + lineBreakAt(source, test.start) +
    source.slice(start, test.chainEnd) + '.skip' + source.slice(test.chainEnd);
  return { ok: true, text, line: test.line };
}

/**
 * Reverts {@link quarantineJsTest}: removes the FlakeHound note line and the `.skip` it added.
 * Returns `not_quarantined` when the test has no note right above it, so a test skipped by
 * hand is never touched. Throws a `RangeError` for an invalid target.
 */
export function unquarantineJsTest(source: string, target: EditTarget): EditResult {
  checkTarget(target);
  const found = findTarget(source, target, (test) => test.kind === 'quarantined');
  if (!found.ok) return found;
  const { test } = found;
  const start = lineStart(source, test.start);
  const noteStart = afterBom(source, lineStart(source, start - 1));
  const text = source.slice(0, noteStart) + source.slice(start, test.chainEnd - '.skip'.length) + source.slice(test.chainEnd);
  return { ok: true, text, line: test.line };
}

function findTarget(
  source: string,
  target: EditTarget,
  wanted: (test: JsTest) => boolean,
): { readonly ok: true; readonly test: JsTest } | EditFailure {
  if (source.length > MAX_SOURCE_LENGTH) {
    return { ok: false, code: 'unsupported', message: `source is longer than ${MAX_SOURCE_LENGTH} characters` };
  }
  const named = findJsTests(source).filter((test) => test.name === target.name);
  const chosen = named.filter(wanted);
  if (named.length > 0 && chosen.length === 0 && (target.line === undefined || named.some((test) => test.line === target.line))) {
    return { ok: false, code: 'not_quarantined', message: `test ${JSON.stringify(target.name.slice(0, 200))} has no FlakeHound note`, lines: named.map((test) => test.line) };
  }
  const picked = pickMatch(chosen, target, 'test');
  return picked.ok ? { ok: true, test: picked.match } : picked;
}

/** Lists the `test`/`it` calls in code (not in comments or strings) with a literal name. */
function findJsTests(source: string): JsTest[] {
  const mask = jsMask(source);
  const calls = [...source.matchAll(CALL)].filter((match) => mask[match.index] !== 1);
  // Lines where more than one test call starts, whatever their names.
  const shared = new Set<number>();
  const seen = new Set<number>();
  for (const match of calls) {
    const begin = lineStart(source, match.index);
    if (seen.has(begin)) shared.add(begin);
    seen.add(begin);
  }
  const tests: JsTest[] = [];
  for (const match of calls) {
    const start = match.index;
    const name = readLiteral(source, start + match[0].length);
    if (name === undefined) continue;
    const base = match[1] ?? '';
    const chain = match[2] ?? '';
    const chainEnd = start + base.length + chain.length;
    const lineBegin = lineStart(source, start);
    // A test whose line starts inside a comment or template text can't get a note line above it.
    if (mask[lineBegin] === 1 && lineBegin !== start) continue;
    const sharesLine = shared.has(lineBegin);
    const kind = classify(source, base, chain, lineBegin);
    // FlakeHound never writes a note above a shared line, so such a note belongs to no test here.
    tests.push({ name, line: lineAt(source, start), start, chainEnd, kind: sharesLine && kind === 'quarantined' ? 'skipped' : kind, chain: base + chain, sharesLine });
  }
  return tests;
}

function classify(source: string, base: string, chain: string, lineBegin: number): JsTest['kind'] {
  const plain = base === 'it' || base === 'test';
  if (plain && (chain === '.skip' || chain === '.concurrent.skip') && lineBegin > 0) {
    const noteLine = source.slice(afterBom(source, lineStart(source, lineBegin - 1)), lineBegin - 1);
    if (NOTE_LINE.test(noteLine)) return 'quarantined';
  }
  const parts = chain.split('.');
  if (base === 'xit' || base === 'xtest' || parts.includes('skip') || parts.includes('todo')) return 'skipped';
  return plain && (chain === '' || chain === '.concurrent') ? 'plain' : 'other';
}

/** Moves an offset of 0 past a leading byte order mark, so edits keep the BOM first. */
function afterBom(source: string, offset: number): number {
  return offset === 0 && source.startsWith('\uFEFF') ? 1 : offset;
}

/** Decodes the string literal at `at` when it is the whole first argument, else undefined. */
function readLiteral(source: string, at: number): string | undefined {
  const quote = source[at];
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined;
  let value = '';
  let i = at + 1;
  for (; i < source.length; i++) {
    const c = source[i] ?? '';
    if (c === quote) break;
    if ((c === '\n' && quote !== '`') || (quote === '`' && c === '$' && source[i + 1] === '{')) return undefined;
    if (c === '\r' && quote === '`') {
      // Template literals read a raw CRLF or CR as LF.
      value += '\n';
      if (source[i + 1] === '\n') i++;
      continue;
    }
    if (c !== '\\') {
      value += c;
      continue;
    }
    const escape = readEscape(source, i + 1);
    if (escape === undefined) return undefined;
    value += escape.value;
    i = escape.end - 1;
  }
  if (i >= source.length) return undefined;
  const after = /^\s*([,)])/.exec(source.slice(i + 1, i + 200));
  return after === null ? undefined : value;
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };

function readEscape(source: string, at: number): { readonly value: string; readonly end: number } | undefined {
  const c = source[at];
  if (c === undefined) return undefined;
  const hex = c === 'x' ? /^[\da-fA-F]{2}/.exec(source.slice(at + 1)) : c === 'u' ? /^(?:[\da-fA-F]{4}|\{[\da-fA-F]{1,6}\})/.exec(source.slice(at + 1)) : null;
  if (c === 'x' || c === 'u') {
    const code = hex === null ? NaN : Number.parseInt(hex[0].replace(/[{}]/g, ''), 16);
    if (hex === null || code > 0x10ffff) return undefined;
    return { value: String.fromCodePoint(code), end: at + 1 + hex[0].length };
  }
  if (c === '\r') return { value: '', end: source[at + 1] === '\n' ? at + 2 : at + 1 };
  if (c === '\n' || c === '\u2028' || c === '\u2029') return { value: '', end: at + 1 };
  if (/[1-9]/.test(c)) return undefined;
  return { value: SIMPLE_ESCAPES[c] ?? c, end: at + 1 };
}

function fail(code: 'already_quarantined' | 'already_skipped' | 'unsupported', test: JsTest, why: string): EditFailure {
  return { ok: false, code, message: `test ${JSON.stringify(test.name.slice(0, 200))} on line ${test.line} ${why}`, lines: [test.line] };
}
