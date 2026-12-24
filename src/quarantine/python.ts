import {
  checkTarget,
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
import { pyMask } from './scan.ts';

/** A logical line of code: not a continuation, not inside brackets or a string, not blank or a comment. */
interface PyLine {
  /** Offset where the physical line starts (after a leading BOM). */
  readonly start: number;
  /** Offset of its first non-blank character. */
  readonly first: number;
  /** Indent width, tabs to the next multiple of 8 as Python counts them. */
  readonly width: number;
  /** 1-based line number of `start`. */
  readonly line: number;
  /** Offset just after the last physical line of the logical line (brackets, continuations and strings included). */
  readonly end: number;
}

/** A `def test…` at module level or in test classes only (pytest collects nothing else). */
interface PyTest {
  readonly name: string;
  /** Enclosing class names, outermost first. */
  readonly classes: readonly string[];
  readonly line: number;
  /** Offset where the `def` line starts: the note goes right above it. */
  readonly start: number;
  /** Decorator lines above the `def`, as logical lines. */
  readonly decorators: readonly PyLine[];
}

const DEF = /^(?:async[ \t]+)?def[ \t]+([\p{L}_][\p{L}\p{N}_]*)[ \t]*[([]/u;
const CLASS = /^class[ \t]+([\p{L}_][\p{L}\p{N}_]*)/u;
const SKIP_DECORATOR = /^@[ \t]*(?:[\p{L}_][\p{L}\p{N}_]*[ \t]*\.[ \t]*)*skip(?:if|If|Unless)?(?![\p{L}\p{N}_])/u;
const NOTE_DECORATOR = /^[ \t\f]*@pytest\.mark\.skip\(reason="flakehound: quarantined until \d{4}-\d{2}-\d{2}(?: \(#[1-9]\d*\))?"\)[ \t]*\r?$/;
const IMPORT = /^import[ \t]+([^#\r\n;]*)/;

/**
 * Quarantines a pytest test: inserts `@pytest.mark.skip(reason="flakehound: quarantined until
 * YYYY-MM-DD (#issue)")` on its own line right above the `def` (after any other decorators,
 * at the def's indent, with the file's line break). Finds `def` and `async def` functions at
 * module level and methods of `Test…` (or `…TestCase`) classes, nested classes included.
 * `name` is the function name, optionally with its classes (`TestDb::test_connect`), a file
 * part (`tests/test_db.py::…`) or parameters (`test_x[1]` edits `test_x`). With a file part the
 * name is a full pytest node id, so `tests/test_db.py::test_x` means the module-level function.
 * A file that does not `import pytest` at module level before the test is `use_list`, since
 * the decorator would fail with a `NameError`: put the test on the quarantine list
 * (`addToQuarantineList` in `list.ts`) instead; a test already skipped with a decorator
 * (`pytest.mark.skip`, `skipif`, `unittest.skip` …) is `already_skipped`.
 * {@link unquarantinePytestTest} reverts the edit byte for byte. Throws a `RangeError` for an
 * invalid target or mark.
 */
export function quarantinePytestTest(source: string, target: EditTarget, mark: QuarantineMark): EditResult {
  checkTarget(target);
  const note = quarantineNote(mark);
  const found = findTarget(source, target);
  if (!found.ok) return found;
  const { test, lines } = found;
  const texts = test.decorators.map((decorator) => lineText(source, decorator.first));
  if (texts.some((text) => NOTE_DECORATOR.test(text))) return fail('already_quarantined', test, 'is already quarantined');
  if (texts.some((text) => SKIP_DECORATOR.test(text))) return fail('already_skipped', test, 'is already skipped');
  if (!importsPytest(source, lines, test.start)) {
    return fail('use_list', test, 'is in a file that does not `import pytest` before it; add it to the quarantine list instead');
  }
  const indent = source.slice(test.start, firstOf(source, test.start));
  const decorator = `${indent}@pytest.mark.skip(reason="${note}")${lineBreakAt(source, test.start)}`;
  return { ok: true, text: source.slice(0, test.start) + decorator + source.slice(test.start), line: test.line };
}

/**
 * Reverts {@link quarantinePytestTest}: removes the FlakeHound `@pytest.mark.skip` line right
 * above the test's `def`. Returns `not_quarantined` when that line is anything else, so a skip
 * written by hand, or a note moved elsewhere, is never touched. In a file without
 * `import pytest` it returns `use_list`, since FlakeHound can only have quarantined that test
 * on the quarantine list. Throws a `RangeError` for an invalid target.
 */
export function unquarantinePytestTest(source: string, target: EditTarget): EditResult {
  checkTarget(target);
  const found = findTarget(source, target);
  if (!found.ok) return found;
  const { test, lines } = found;
  const last = test.decorators.at(-1);
  if (last === undefined || nextLineStart(source, last.start) !== test.start || !NOTE_DECORATOR.test(lineText(source, last.start))) {
    if (!importsPytest(source, lines, test.start)) {
      return fail('use_list', test, 'has no FlakeHound skip and is in a file that does not `import pytest` before it; remove it from the quarantine list instead');
    }
    return fail('not_quarantined', test, 'has no FlakeHound skip right above it');
  }
  return { ok: true, text: source.slice(0, last.start) + source.slice(test.start), line: test.line };
}

function findTarget(
  source: string,
  target: EditTarget,
): { readonly ok: true; readonly test: PyTest; readonly lines: readonly PyLine[] } | EditFailure {
  if (source.length > MAX_SOURCE_LENGTH) {
    return { ok: false, code: 'unsupported', message: `source is longer than ${MAX_SOURCE_LENGTH} characters` };
  }
  const path = targetPath(target.name);
  const mask = pyMask(source);
  const lines = logicalLines(source, mask);
  const tests = findPytestTests(source, mask, lines).filter(
    (test) => test.name === path.name && (path.classes === undefined || test.classes.join('::') === path.classes.join('::')),
  );
  const picked = pickMatch(tests, target, 'test');
  return picked.ok ? { ok: true, test: picked.match, lines } : picked;
}

/**
 * Splits `file.py::TestA::test_x[1]` into the function name and, when given, its classes. A
 * file part makes it a full node id, so the classes are exactly the parts between (maybe none).
 */
function targetPath(name: string): { readonly name: string; readonly classes?: readonly string[] } {
  const bracket = name.indexOf('[');
  const bare = bracket > 0 && name.endsWith(']') ? name.slice(0, bracket) : name;
  const parts = bare.split('::');
  const nodeId = parts.length > 1 && /\.py$/.test(parts[0] ?? '');
  if (nodeId) parts.shift();
  const fn = parts.pop() ?? '';
  return nodeId || parts.length > 0 ? { name: fn, classes: parts } : { name: fn };
}

/** Lists the test functions pytest would collect by default, with their classes and decorators. */
function findPytestTests(source: string, mask: Uint8Array, lines: readonly PyLine[]): PyTest[] {
  const scope: { readonly width: number; readonly name?: string }[] = [];
  const tests: PyTest[] = [];
  lines.forEach((line, index) => {
    while ((scope.at(-1)?.width ?? -1) >= line.width) scope.pop();
    const text = lineText(source, line.first);
    const def = DEF.exec(text);
    const cls = def === null ? CLASS.exec(text) : null;
    if (def !== null) {
      const name = def[1] ?? '';
      if (name.startsWith('test') && scope.every((entry) => entry.name !== undefined)) {
        const classes = scope.map((entry) => entry.name ?? '');
        tests.push({ name, classes, line: line.line, start: line.start, decorators: decoratorsAbove(source, lines, index) });
      }
      scope.push({ width: line.width });
    } else if (cls !== null) {
      const name = cls[1] ?? '';
      // A class pytest does not collect hides its methods, like a function does.
      const collected = name.startsWith('Test') || /TestCase\b/.test(classBases(source, mask, line));
      scope.push(collected ? { width: line.width, name } : { width: line.width });
    }
  });
  return tests;
}

/**
 * The base list of a class header, read across all its physical lines (Black wraps long ones)
 * with strings and comments blanked, or `''` when it has none. A type-parameter list
 * (`class C[T]`) is skipped, and the bases run to the bracket that closes them.
 */
function classBases(source: string, mask: Uint8Array, line: PyLine): string {
  let code = '';
  for (let i = line.first; i < line.end; i++) code += mask[i] === 1 ? ' ' : source[i];
  let i = CLASS.exec(code)?.[0].length ?? code.length;
  i = skipBlanks(code, i);
  if (code[i] === '[') i = skipBlanks(code, closingBracket(code, i));
  return code[i] === '(' ? code.slice(i + 1, closingBracket(code, i) - 1) : '';
}

/** Offset just after the bracket that closes the one at `open`, or the text length. */
function closingBracket(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return i + 1;
  }
  return code.length;
}

/** Offset of the first character from `start` that is not whitespace or a line break. */
function skipBlanks(code: string, start: number): number {
  let i = start;
  while (i < code.length && /\s/.test(code[i] ?? '')) i++;
  return i;
}

/** The decorator lines right above the logical line at `index`, at the same indent. */
function decoratorsAbove(source: string, lines: readonly PyLine[], index: number): PyLine[] {
  const width = lines[index]?.width;
  let first = index;
  while (first > 0 && lines[first - 1]?.width === width && source[lines[first - 1]?.first ?? 0] === '@') first--;
  return lines.slice(first, index);
}

/**
 * True when a module-level `import` before offset `before` binds the name `pytest`
 * (`import pytest`, `import os, pytest`). A later import would come too late for a decorator.
 */
function importsPytest(source: string, lines: readonly PyLine[], before: number): boolean {
  return lines.some((line) => {
    if (line.width !== 0 || line.start >= before) return false;
    const names = IMPORT.exec(lineText(source, line.first))?.[1];
    return names !== undefined && names.split(',').some((part) => part.trim() === 'pytest');
  });
}

/** Splits the source into numbered logical lines that span brackets, continuations and strings, skipping blank and comment lines. */
function logicalLines(source: string, mask: Uint8Array): PyLine[] {
  const lines: { start: number; first: number; width: number; line: number; end: number }[] = [];
  let depth = 0;
  let continued = false;
  let number = 0;
  for (let pos = source.startsWith('\uFEFF') ? 1 : 0; pos < source.length; ) {
    const end = nextLineStart(source, pos);
    const first = firstOf(source, pos);
    const inString = pos > 0 && mask[pos - 1] === 1;
    const blank = first >= end || source[first] === '\n' || source[first] === '\r' || source[first] === '#';
    const joined = depth > 0 || continued || inString;
    const previous = lines.at(-1);
    number++;
    if (!joined && !blank) lines.push({ start: pos, first, width: indentWidth(source.slice(pos, first)), line: number, end });
    else if (joined && previous !== undefined) previous.end = end;
    let last = -1;
    for (let i = pos; i < end; i++) {
      if (mask[i] === 1) continue;
      const c = source[i] ?? '';
      if (c === '(' || c === '[' || c === '{') depth++;
      else if ((c === ')' || c === ']' || c === '}') && depth > 0) depth--;
      if (c !== '\n' && c !== '\r' && c !== ' ' && c !== '\t') last = i;
    }
    // A backslash right before the line break joins the next line to this one.
    continued = last !== -1 && source[last] === '\\' && /^\r?\n?$/.test(source.slice(last + 1, end));
    pos = end;
  }
  return lines;
}

/** Offset of the first character after the spaces, tabs and form feeds starting at `start`. */
function firstOf(source: string, start: number): number {
  let i = start;
  while (source[i] === ' ' || source[i] === '\t' || source[i] === '\f') i++;
  return i;
}

function indentWidth(indent: string): number {
  let width = 0;
  for (const c of indent) {
    if (c === '\t') width += 8 - (width % 8);
    else if (c === ' ') width++;
    else width = 0;
  }
  return width;
}

/** The line holding `offset` from `offset` on, without its `\n` (a `\r` before it is kept). */
function lineText(source: string, offset: number): string {
  const end = source.indexOf('\n', offset);
  return source.slice(offset, end === -1 ? source.length : end);
}

function fail(code: 'already_quarantined' | 'already_skipped' | 'not_quarantined' | 'use_list', test: PyTest, why: string): EditFailure {
  const name = [...test.classes, test.name].join('::');
  return { ok: false, code, message: `test ${JSON.stringify(name.slice(0, 200))} on line ${test.line} ${why}`, lines: [test.line] };
}
