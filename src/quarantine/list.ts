import { MAX_SOURCE_LENGTH, NOTE_PATTERN, parseQuarantineNote, quarantineNote, type EditFailure, type EditResult, type QuarantineMark } from './note.ts';

/** Default name of the pytest quarantine list, read by the `conftest.py` snippet in `docs/quarantine.md`. */
export const QUARANTINE_LIST_FILE = 'quarantine.txt';

/** Longest node id the list takes, in UTF-16 code units; longer ids are `unsupported`. */
export const MAX_NODE_ID_LENGTH = 4096;

/** `#` starts the note; line breaks (Python's too) and other control characters would split or hide an entry. */
const BAD_CHARACTER = /[#\x00-\x1f\x7f\x85\u2028\u2029]/;

/** One line of the list that names a node id. */
interface Entry {
  readonly id: string;
  /** Text after the first `#`, trimmed, or undefined when the line has none. */
  readonly comment: string | undefined;
  /** The line without its line break (and without a leading BOM). */
  readonly body: string;
  /** 1-based line number. */
  readonly line: number;
  /** Offset where the line's text starts (after a leading BOM). */
  readonly start: number;
  /** Offset just after the line's `\n`, or the text length for a last line without one. */
  readonly end: number;
}

/**
 * Adds `<node id>  # flakehound: quarantined until YYYY-MM-DD (#issue)` to a quarantine list of
 * pytest node ids, for test files that do not `import pytest` (where the decorator edit returns
 * `use_list`). The entry goes at the end with the file's line break; a list without a final
 * line break keeps having none. `nodeId` is a full pytest node id such as
 * `tests/test_db.py::TestPool::test_retry` (see {@link pytestNodeId}); one with parameters
 * (`…::test_x[1]`) skips only that case. A node id already on the list, or covered by an entry
 * without its parameters, is `already_quarantined` when FlakeHound wrote that entry and
 * `already_skipped` when someone wrote it by hand. A node id with a line break, control
 * character or `#`, or one that is not a node id, is `unsupported`. Returns the new text and the
 * entry's line. {@link removeFromQuarantineList} reverts it byte for byte. Throws a `RangeError`
 * for an empty node id or an invalid mark.
 */
export function addToQuarantineList(list: string, nodeId: string, mark: QuarantineMark): EditResult {
  const note = quarantineNote(mark);
  const refused = checkNodeId(nodeId) ?? checkList(list);
  if (refused !== undefined) return refused;
  const base = withoutParameters(nodeId);
  const listed = listEntries(list).find((entry) => entry.id === nodeId || entry.id === base);
  if (listed !== undefined) {
    const ours = listed.comment !== undefined && NOTE_PATTERN.test(listed.comment);
    const as = listed.id === nodeId ? '' : ` as ${quote(listed.id)}`;
    return {
      ok: false,
      code: ours ? 'already_quarantined' : 'already_skipped',
      message: `node id ${quote(nodeId)} is already on the list${as} on line ${listed.line}`,
      lines: [listed.line],
    };
  }
  const entry = `${nodeId}  # ${note}`;
  // After a lone `\r` at the end, `\r\n`: remove takes a `\r` before the `\n` along with it.
  const lineBreak = list.endsWith('\r') ? '\r\n' : lastLineBreak(list);
  const breaks = count(list, '\n');
  if (list === '' || list === '\uFEFF' || list.endsWith('\n')) return { ok: true, text: list + entry + lineBreak, line: breaks + 1 };
  return { ok: true, text: list + lineBreak + entry, line: breaks + 2 };
}

/**
 * Reverts {@link addToQuarantineList}: removes the line `<node id>  # <FlakeHound note>` for
 * `nodeId`. Lines written by hand, even for the same node id, are left alone, so this returns
 * `not_quarantined` when only such lines name it, or when nothing does, and `ambiguous` when
 * FlakeHound's line for it appears more than once. Returns the new text and the removed line's
 * number. A node id the list could not hold is `unsupported`. Throws a `RangeError` for an
 * empty node id.
 */
export function removeFromQuarantineList(list: string, nodeId: string): EditResult {
  const refused = checkNodeId(nodeId) ?? checkList(list);
  if (refused !== undefined) return refused;
  const named = listEntries(list).filter((entry) => entry.id === nodeId);
  const ours = named.filter((entry) => isOurs(entry));
  const only = ours[0];
  if (ours.length > 1) {
    const lines = ours.map((entry) => entry.line);
    return { ok: false, code: 'ambiguous', message: `node id ${quote(nodeId)} is on the list ${ours.length} times; fix the list by hand`, lines };
  }
  if (only === undefined) {
    const why = named.length === 0 ? 'is not on the list' : 'is on the list only in lines FlakeHound did not write';
    return { ok: false, code: 'not_quarantined', message: `node id ${quote(nodeId)} ${why}`, lines: named.map((entry) => entry.line) };
  }
  if (list[only.end - 1] === '\n') return { ok: true, text: list.slice(0, only.start) + list.slice(only.end), line: only.line };
  // The last line has no line break: take the one before it, so a list that had no final break still has none.
  const before = only.start > 0 && list[only.start - 1] === '\n' ? only.start - (list[only.start - 2] === '\r' ? 2 : 1) : only.start;
  return { ok: true, text: list.slice(0, before), line: only.line };
}

/**
 * The pytest node id for a test in the file at `path` (relative to the pytest rootdir), for the
 * quarantine list. `name` may already be a full node id (`tests/test_db.py::test_x`), which is
 * returned as it is; otherwise it is the test name with any classes (`TestDb::test_x`).
 * Backslashes in `path` become `/` and a leading `./` is dropped, as pytest writes node ids.
 */
export function pytestNodeId(path: string, name: string): string {
  if (/^[^:]*\.py::/.test(name)) return name;
  return `${path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')}::${name}`;
}

/** Why the list cannot hold `nodeId`, or undefined when it can. Throws a `RangeError` for an empty one. */
function checkNodeId(nodeId: string): EditFailure | undefined {
  if (typeof nodeId !== 'string' || nodeId === '') throw new RangeError('nodeId must be a non-empty string');
  const why =
    nodeId.length > MAX_NODE_ID_LENGTH
      ? `is longer than ${MAX_NODE_ID_LENGTH} characters`
      : BAD_CHARACTER.test(nodeId)
        ? 'holds a line break, control character or `#`, which the list cannot hold'
        : nodeId.trim() !== nodeId
          ? 'starts or ends with whitespace'
          : !isNodeId(nodeId)
            ? 'is not a pytest node id like `tests/test_db.py::test_x`'
            : undefined;
  return why === undefined ? undefined : { ok: false, code: 'unsupported', message: `node id ${quote(nodeId)} ${why}` };
}

function checkList(list: string): EditFailure | undefined {
  if (list.length <= MAX_SOURCE_LENGTH) return undefined;
  return { ok: false, code: 'unsupported', message: `quarantine list is longer than ${MAX_SOURCE_LENGTH} characters` };
}

/** `<file>.py::<name>` with no empty part between the `::` of the name (parameters may hold `::`). */
function isNodeId(nodeId: string): boolean {
  const separator = nodeId.indexOf('::');
  const names = withoutParameters(nodeId).slice(separator + 2).split('::');
  return separator !== -1 && nodeId.slice(0, separator).endsWith('.py') && names.every((part) => part !== '');
}

/**
 * `…::test_x[1]` without `[1]`; other node ids as they are. The parameters start at the first `[`
 * after the file part: class and test names cannot hold `[`, but a parameter id can hold `::`
 * (`test_host[::1]`). Matches the `conftest.py` snippet.
 */
function withoutParameters(nodeId: string): string {
  const name = nodeId.indexOf('::') + 2;
  const bracket = nodeId.indexOf('[', name);
  return name > 1 && bracket > name && nodeId.endsWith(']') ? nodeId.slice(0, bracket) : nodeId;
}

/** The lines of the list that name a node id: text before the first `#`, trimmed. Blank and comment lines are left out. */
function listEntries(list: string): Entry[] {
  const entries: Entry[] = [];
  let start = list.startsWith('\uFEFF') ? 1 : 0;
  for (let line = 1; start < list.length; line++) {
    const newline = list.indexOf('\n', start);
    const end = newline === -1 ? list.length : newline + 1;
    const body = list.slice(start, newline === -1 ? end : list[newline - 1] === '\r' ? newline - 1 : newline);
    const hash = body.indexOf('#');
    const id = (hash === -1 ? body : body.slice(0, hash)).trim();
    if (id !== '') entries.push({ id, comment: hash === -1 ? undefined : body.slice(hash + 1).trim(), body, line, start, end });
    start = end;
  }
  return entries;
}

/** True for exactly the line {@link addToQuarantineList} writes, with a note it would write. */
function isOurs(entry: Entry): boolean {
  const { comment } = entry;
  if (comment === undefined || entry.body !== `${entry.id}  # ${comment}`) return false;
  const mark = parseQuarantineNote(comment);
  return mark !== undefined && quarantineNote(mark) === comment;
}

/** The list's last line break, else `\n`. */
function lastLineBreak(list: string): string {
  const at = list.lastIndexOf('\n');
  return at > 0 && list[at - 1] === '\r' ? '\r\n' : '\n';
}

function count(text: string, character: string): number {
  let n = 0;
  for (let i = text.indexOf(character); i !== -1; i = text.indexOf(character, i + 1)) n++;
  return n;
}

function quote(text: string): string {
  return JSON.stringify(text.slice(0, 200));
}
