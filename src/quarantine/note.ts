/** When a quarantine ends and which issue tracks it. */
export interface QuarantineMark {
  /** Last day of the quarantine, `YYYY-MM-DD`. Must be a real calendar date. */
  readonly until: string;
  /** Number of the tracking issue, a whole number from 1. */
  readonly issue?: number;
}

/** Why a quarantine edit could not be made. The source text is left as it was. */
export type EditErrorCode =
  /** No test with that name in the file. */
  | 'not_found'
  /** Several tests match; pass `line` to pick one. */
  | 'ambiguous'
  /** The test already carries a FlakeHound note. */
  | 'already_quarantined'
  /** The test is already skipped by hand (`test.skip`, `xit`, `t.Skip` …). */
  | 'already_skipped'
  /** The test is written in a form the editor does not change (`test.each`, a one-line Go func …). */
  | 'unsupported'
  /** Un-quarantine found no FlakeHound note on that test. */
  | 'not_quarantined'
  /**
   * The test is in a pytest file that does not `import pytest`, so the decorator edit cannot be
   * made: add its node id to the quarantine list (`addToQuarantineList`) instead, or remove it.
   */
  | 'use_list';

/** Outcome of a quarantine or un-quarantine edit. `line` is the 1-based line of the test in the input text. */
export type EditResult =
  | { readonly ok: true; readonly text: string; readonly line: number }
  | { readonly ok: false; readonly code: EditErrorCode; readonly message: string; readonly lines?: readonly number[] };

/** The failure half of {@link EditResult}. */
export type EditFailure = Extract<EditResult, { readonly ok: false }>;

/** Which test to edit: its name as written in the source, and the line when the name repeats. */
export interface EditTarget {
  readonly name: string;
  /** 1-based line where the test starts, to pick one of several tests with the same name. */
  readonly line?: number;
}

/** Longest source file the editors read, in UTF-16 code units; longer files are `unsupported`. */
export const MAX_SOURCE_LENGTH = 2_000_000;

/** Note text with optional issue, as written by {@link quarantineNote}. Captures the date and issue. */
export const NOTE_PATTERN = /flakehound: quarantined until (\d{4}-\d{2}-\d{2})(?!\d)(?: \(#([1-9]\d*)\))?/;

/**
 * The note FlakeHound writes next to a quarantined test, for example
 * `flakehound: quarantined until 2027-01-31 (#42)`. It is built only from the date and the
 * issue number, never from test names, so it is safe inside comments and string literals.
 * Throws a `RangeError` for a date that is not a real `YYYY-MM-DD` day or an invalid issue.
 */
export function quarantineNote(mark: QuarantineMark): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(mark.until));
  const date = match === null ? undefined : new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (match === null || date === undefined || date.toISOString().slice(0, 10) !== mark.until) {
    throw new RangeError(`until must be a real date written YYYY-MM-DD, got ${JSON.stringify(String(mark.until).slice(0, 40))}`);
  }
  const { issue } = mark;
  if (issue !== undefined && (!Number.isSafeInteger(issue) || issue < 1)) {
    throw new RangeError(`issue must be a whole number from 1, got ${String(issue)}`);
  }
  return `flakehound: quarantined until ${mark.until}${issue === undefined ? '' : ` (#${issue})`}`;
}

/**
 * Reads a note written by {@link quarantineNote} back into its date and issue. Returns
 * undefined when there is no note, or when the note is one {@link quarantineNote} would refuse
 * to write (a date that is not a real day, an issue number past `Number.MAX_SAFE_INTEGER`).
 */
export function parseQuarantineNote(text: string): QuarantineMark | undefined {
  const match = NOTE_PATTERN.exec(text);
  if (match === null) return undefined;
  const mark = match[2] === undefined ? { until: match[1] ?? '' } : { until: match[1] ?? '', issue: Number(match[2]) };
  try {
    return quarantineNote(mark) === match[0] ? mark : undefined;
  } catch {
    return undefined;
  }
}

/** Checks the target and returns its `line`. Throws a `RangeError` for a bad name or line. */
export function checkTarget(target: EditTarget): number | undefined {
  if (typeof target.name !== 'string' || target.name === '') throw new RangeError('name must be a non-empty string');
  const { line } = target;
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
    throw new RangeError(`line must be a whole number from 1, got ${String(line)}`);
  }
  return line;
}

/** Picks the one match for a target, or says why there is none. */
export function pickMatch<T extends { readonly line: number }>(
  matches: readonly T[],
  target: EditTarget,
  what: string,
): { readonly ok: true; readonly match: T } | EditFailure {
  const chosen = target.line === undefined ? matches : matches.filter((match) => match.line === target.line);
  const only = chosen[0];
  if (chosen.length === 1 && only !== undefined) return { ok: true, match: only };
  const name = JSON.stringify(target.name.slice(0, 200));
  if (chosen.length === 0) {
    const where = target.line === undefined ? '' : ` on line ${target.line}`;
    return { ok: false, code: 'not_found', message: `no ${what} named ${name}${where}`, lines: matches.map((match) => match.line) };
  }
  return { ok: false, code: 'ambiguous', message: `${chosen.length} ${what}s named ${name}; pass line`, lines: chosen.map((match) => match.line) };
}

/** 1-based line number of a character offset. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** Offset where the line holding `offset` starts. */
export function lineStart(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1;
}

/** Offset just after the line break ending the line holding `offset`, or the text length. */
export function nextLineStart(text: string, offset: number): number {
  const end = text.indexOf('\n', offset);
  return end === -1 ? text.length : end + 1;
}

/** The line break used by the line holding `offset`, else the file's first one, else `\n`. */
export function lineBreakAt(text: string, offset: number): string {
  const end = text.indexOf('\n', offset);
  const at = end === -1 ? text.indexOf('\n') : end;
  return at > 0 && text[at - 1] === '\r' ? '\r\n' : '\n';
}

/** Leading spaces and tabs of the line starting at `start`. */
export function indentAt(text: string, start: number): string {
  return /^[ \t]*/.exec(text.slice(start, start + 400))?.[0] ?? '';
}
