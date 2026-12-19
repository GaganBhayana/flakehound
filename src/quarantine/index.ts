import { quarantineGoTest, unquarantineGoTest } from './go.ts';
import { quarantineJsTest, unquarantineJsTest } from './javascript.ts';
import { quarantinePytestTest, unquarantinePytestTest } from './python.ts';
import type { EditResult, EditTarget, QuarantineMark } from './note.ts';

export { quarantineGoTest, unquarantineGoTest } from './go.ts';
export { quarantineJsTest, unquarantineJsTest } from './javascript.ts';
export { addToQuarantineList, MAX_NODE_ID_LENGTH, pytestNodeId, QUARANTINE_LIST_FILE, removeFromQuarantineList } from './list.ts';
export { quarantinePytestTest, unquarantinePytestTest } from './python.ts';
export {
  MAX_SOURCE_LENGTH,
  NOTE_PATTERN,
  parseQuarantineNote,
  quarantineNote,
  type EditErrorCode,
  type EditFailure,
  type EditResult,
  type EditTarget,
  type QuarantineMark,
} from './note.ts';

/** Source languages the quarantine editors change. */
export type QuarantineLanguage = 'javascript' | 'go' | 'python';

/** The editor language for a test file path, by extension, or undefined when there is none. */
export function quarantineLanguage(path: string): QuarantineLanguage | undefined {
  if (/\.[cm]?[jt]sx?$/.test(path)) return 'javascript';
  if (path.endsWith('_test.go')) return 'go';
  if (path.endsWith('.py')) return 'python';
  return undefined;
}

/**
 * Quarantines one test in the file at `path` (used only to pick the language) and returns the
 * new text. Files of other languages are `unsupported`; a pytest file without `import pytest`
 * is `use_list`: put `pytestNodeId(path, target.name)` on the quarantine list with
 * {@link addToQuarantineList} instead. Throws a `RangeError` for an invalid target or mark.
 */
export function quarantineTest(path: string, source: string, target: EditTarget, mark: QuarantineMark): EditResult {
  const language = quarantineLanguage(path);
  if (language === 'javascript') return quarantineJsTest(source, target, mark);
  if (language === 'go') return quarantineGoTest(source, target, mark);
  if (language === 'python') return quarantinePytestTest(source, target, mark);
  return unsupportedPath(path);
}

/** Reverts {@link quarantineTest} for one test, byte for byte. Throws a `RangeError` for an invalid target. */
export function unquarantineTest(path: string, source: string, target: EditTarget): EditResult {
  const language = quarantineLanguage(path);
  if (language === 'javascript') return unquarantineJsTest(source, target);
  if (language === 'go') return unquarantineGoTest(source, target);
  if (language === 'python') return unquarantinePytestTest(source, target);
  return unsupportedPath(path);
}

function unsupportedPath(path: string): EditResult {
  return { ok: false, code: 'unsupported', message: `no quarantine editor for ${JSON.stringify(path.slice(-200))}` };
}
