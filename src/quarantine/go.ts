import {
  checkTarget,
  indentAt,
  lineAt,
  lineBreakAt,
  MAX_SOURCE_LENGTH,
  nextLineStart,
  pickMatch,
  quarantineNote,
  type EditFailure,
  type EditResult,
  type EditTarget,
  type QuarantineMark,
} from './note.ts';
import { goMask } from './scan.ts';

/** A top-level `func TestXxx(t *testing.T) {` declaration. */
interface GoTest {
  readonly name: string;
  readonly line: number;
  readonly start: number;
  /** The `*testing.T` parameter name; undefined when the signature is not on one line ending in `{`. */
  readonly param?: string;
}

const FUNC = /^func[ \t]+(Test[\p{L}\p{N}_]*)[ \t]*\(/gmu;
const SIGNATURE = /^func[ \t]+Test[\p{L}\p{N}_]*[ \t]*\([ \t]*([\p{L}_][\p{L}\p{N}_]*)[ \t]+\*[ \t]*testing\.T[ \t]*\)[ \t]*\{[ \t]*(?:\/\/[^\n]*)?\r?$/u;
const NOTE_CALL = /^[ \t]*([\p{L}_][\p{L}\p{N}_]*)\.Skip\("flakehound: quarantined until \d{4}-\d{2}-\d{2}(?: \(#[1-9]\d*\))?"\)[ \t]*\r?$/u;

/**
 * Quarantines a Go test: inserts `t.Skip("flakehound: quarantined until YYYY-MM-DD (#issue)")`
 * as the first line of `func TestName(t *testing.T) {`, one tab deeper than the `func` line,
 * with the file's line break. Subtests (`TestName/case`) can't be skipped from outside their
 * parent and are `unsupported`, as are signatures split over lines, one-line bodies and a `_`
 * parameter. {@link unquarantineGoTest} reverts the edit byte for byte. Throws a `RangeError`
 * for an invalid target or mark.
 */
export function quarantineGoTest(source: string, target: EditTarget, mark: QuarantineMark): EditResult {
  checkTarget(target);
  const note = quarantineNote(mark);
  const found = findTarget(source, target);
  if (!found.ok) return found;
  const { test, bodyStart } = found;
  const first = lineText(source, bodyStart);
  const param = test.param ?? '';
  if (NOTE_CALL.exec(first)?.[1] === param) return fail('already_quarantined', test, 'is already quarantined');
  if (first.trimStart().startsWith(`${param}.Skip`)) return fail('already_skipped', test, 'is already skipped');
  const line = indentAt(source, test.start) + '\t' + `${param}.Skip("${note}")` + lineBreakAt(source, test.start);
  return { ok: true, text: source.slice(0, bodyStart) + line + source.slice(bodyStart), line: test.line };
}

/**
 * Reverts {@link quarantineGoTest}: removes the `t.Skip("flakehound: …")` line that starts the
 * test's body. Returns `not_quarantined` when the body does not start with one, so a skip
 * written by hand is never touched. Throws a `RangeError` for an invalid target.
 */
export function unquarantineGoTest(source: string, target: EditTarget): EditResult {
  checkTarget(target);
  const found = findTarget(source, target);
  if (!found.ok) return found;
  const { test, bodyStart } = found;
  const end = nextLineStart(source, bodyStart);
  if (NOTE_CALL.exec(lineText(source, bodyStart))?.[1] !== test.param) {
    return fail('not_quarantined', test, 'has no FlakeHound skip');
  }
  return { ok: true, text: source.slice(0, bodyStart) + source.slice(end), line: test.line };
}

function findTarget(
  source: string,
  target: EditTarget,
): { readonly ok: true; readonly test: GoTest; readonly bodyStart: number } | EditFailure {
  if (source.length > MAX_SOURCE_LENGTH) {
    return { ok: false, code: 'unsupported', message: `source is longer than ${MAX_SOURCE_LENGTH} characters` };
  }
  if (target.name.includes('/')) {
    return { ok: false, code: 'unsupported', message: 'a Go subtest can only be skipped inside its parent; quarantine the parent test' };
  }
  const picked = pickMatch(findGoTests(source).filter((test) => test.name === target.name), target, 'test');
  if (!picked.ok) return picked;
  const test = picked.match;
  if (test.param === undefined || test.param === '_') {
    return fail('unsupported', test, 'must be written `func Name(t *testing.T) {` with a named parameter and the body on the next lines');
  }
  const bodyStart = nextLineStart(source, test.start);
  if (bodyStart === source.length && !source.endsWith('\n')) return fail('unsupported', test, 'has no body');
  return { ok: true, test, bodyStart };
}

/** Lists the top-level test functions in code (not in comments or raw strings). */
function findGoTests(source: string): GoTest[] {
  const mask = goMask(source);
  const tests: GoTest[] = [];
  for (const match of source.matchAll(FUNC)) {
    if (mask[match.index] === 1) continue;
    const signature = SIGNATURE.exec(lineText(source, match.index));
    const base = { name: match[1] ?? '', line: lineAt(source, match.index), start: match.index };
    tests.push(signature?.[1] === undefined ? base : { ...base, param: signature[1] });
  }
  return tests;
}

/** The line starting at `start`, without its `\n` (a `\r` before it is kept). */
function lineText(source: string, start: number): string {
  const end = source.indexOf('\n', start);
  return source.slice(start, end === -1 ? source.length : end);
}

function fail(code: 'already_quarantined' | 'already_skipped' | 'unsupported' | 'not_quarantined', test: GoTest, why: string): EditFailure {
  return { ok: false, code, message: `test ${JSON.stringify(test.name.slice(0, 200))} on line ${test.line} ${why}`, lines: [test.line] };
}
