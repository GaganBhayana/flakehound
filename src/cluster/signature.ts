import { createHash } from 'node:crypto';
import { checkRootDir, MAX_MESSAGE_LENGTH, MAX_TEXT_LENGTH, repoPath, type TestResult } from '../junit/normalise.ts';

/** What one failure looks like once the parts that change from run to run are taken out. */
export interface FailureSignature {
  /** 16 hex chars hashed from `message` and `frames`. Equal for two runs of the same failure. */
  readonly key: string;
  /** The failure message with placeholders, whitespace collapsed, at most {@link MAX_SIGNATURE_MESSAGE_LENGTH} chars. */
  readonly message: string;
  /**
   * Up to `maxFrames` in-repo stack frames, innermost first, as `file in function` (or just
   * `file`). Line and column numbers are left out so a frame survives edits above it.
   */
  readonly frames: readonly string[];
}

/** Options for {@link failureSignature}. */
export interface SignatureOptions {
  /** How many in-repo frames to keep. A whole number, 0 or more. */
  readonly maxFrames?: number;
  /**
   * Absolute path of the checkout. Removed from paths in frames and messages, as are the
   * GitHub-hosted runner checkout paths (`/home/runner/work/<repo>/<repo>/` and the like).
   */
  readonly rootDir?: string;
}

/** Frames kept when `maxFrames` is not given. */
export const DEFAULT_MAX_FRAMES = 3;
/** Longest signature message; longer ones are cut and end with `…`. */
export const MAX_SIGNATURE_MESSAGE_LENGTH = 500;

/**
 * Builds the signature of one failed or errored result from its `message` and `stack`.
 * Numbers, hex ids, UUIDs, temporary paths, timestamps, IP addresses and ports become
 * placeholders; frames from dependencies, the runtime and the standard library are skipped.
 * When the message is missing or generic (gotestsum writes `Failed`), the first failure line
 * of the stack is used instead. Throws a `RangeError` for an invalid `maxFrames` or `rootDir`.
 */
export function failureSignature(failure: Pick<TestResult, 'message' | 'stack'>, options: SignatureOptions = {}): FailureSignature {
  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 0) {
    throw new RangeError(`maxFrames must be a whole number, 0 or more, got ${String(maxFrames)}`);
  }
  const rootDir = checkRootDir(options.rootDir);
  const stack = (failure.stack ?? '').slice(0, MAX_TEXT_LENGTH);
  const rawLines = stack.split('\n');
  const lines = rawLines.map((line) => line.trim());
  const parsed = lines.map(parseFrame);
  const traceback = stack.includes(TRACEBACK);
  // Python prints the outermost call first, in tracebacks and in pytest's long and short formats.
  const outermostFirst = traceback || parsed.some((frame) => frame?.path?.endsWith('.py') === true);

  const frames: string[] = [];
  const ordered = outermostFirst ? parsed.toReversed() : parsed;
  for (const frame of ordered) {
    if (frames.length >= maxFrames) break;
    const shown = frame === undefined ? undefined : showFrame(frame, rootDir);
    if (shown !== undefined && shown !== frames.at(-1)) frames.push(shown);
  }

  const own = (failure.message ?? '').slice(0, MAX_MESSAGE_LENGTH).trim();
  const text = own !== '' && !GENERIC_MESSAGES.has(own.toLowerCase()) ? own : ((traceback ? tracebackMessage(rawLines) : stackMessage(rawLines, lines, parsed)) ?? own);
  const message = cut(normaliseFailureText(text, rootDir), MAX_SIGNATURE_MESSAGE_LENGTH);
  const key = createHash('sha256').update(JSON.stringify([message, frames])).digest('hex').slice(0, 16);
  return { key, message, frames };
}

/**
 * Replaces the run-specific parts of failure text with placeholders: `<tmp>` for temporary
 * paths, `<time>` for dates and times, `<uuid>`, `<ip>`, `<port>`, `<hex>` for `0x…`, `@…`
 * object hashes and long mixed hex ids, and `<n>` for other numbers not glued to a word
 * (`TS2345` and `test_2` stay). The checkout path (`rootDir`, if given, and runner checkout
 * paths) is removed and whitespace collapsed. Runs in linear time on any input.
 * Throws a `RangeError` when `rootDir` is not an absolute path below the filesystem root.
 */
export function normaliseFailureText(text: string, rootDir?: string): string {
  let value = text;
  const root = checkRootDir(rootDir);
  if (root !== undefined) {
    value = value.split(root + '/').join('').split(root.replaceAll('/', '\\') + '\\').join('');
  }
  for (const [pattern, placeholder] of TEXT_RULES) value = value.replace(pattern, placeholder);
  return value.replace(/\s+/g, ' ').trim();
}

const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*';
const PATH_REST = String.raw`[^\s'"\x60<>()[\]{},;]*`;

/** Applied in order. Every pattern is either anchored on a literal or bounded, so none backtracks badly. */
const TEXT_RULES: readonly (readonly [RegExp, string])[] = [
  // Temporary directories: POSIX, macOS, the runner's RUNNER_TEMP and Windows.
  [new RegExp(String.raw`(?<![\w.~-])(?:/private)?/(?:tmp|var/tmp|var/folders)/` + PATH_REST, 'g'), '<tmp>'],
  [new RegExp(String.raw`/home/runner/work/_temp/` + PATH_REST, 'g'), '<tmp>'],
  [
    new RegExp(
      String.raw`\b[A-Za-z]:[\\/](?:Users[\\/][^\\/\s'"<>]+[\\/]AppData[\\/]Local[\\/]Temp|Windows[\\/]Temp|a[\\/]_temp)[\\/]` + PATH_REST,
      'gi',
    ),
    '<tmp>',
  ],
  // Checkout paths on GitHub-hosted runners and in container jobs.
  [/(?:\/home\/runner\/work|\/Users\/runner\/work|\/__w)\/[^/\s'"<>]+\/[^/\s'"<>]+\//g, ''],
  [/\b[A-Za-z]:[\\/]a[\\/][^\\/\s'"<>]+[\\/][^\\/\s'"<>]+[\\/]/g, ''],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  // `Mon, 14 Dec 2026` (RFC 2822) and `Mon Dec 14 2026` (Date#toString); the time follows below.
  [new RegExp(String.raw`\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? (?:\d{1,2} )?${MONTH} (?:\d{1,2},? )?\d{4}\b`, 'g'), '<time>'],
  [/\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\w:])/g, '<time>'],
  [/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?(?![\w:])/g, '<time>'],
  [/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g, '<ip>'],
  // At least two colons, as every IPv6 address has, so Python slices such as `[a:b]` stay; zone ids allowed.
  [/\[[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*(?:%[\w.-]+)?\]/gi, '<ip>'],
  [/(?<=localhost|<ip>):\d{1,5}\b/gi, ':<port>'],
  [/(?<=\bport[ =:] ?)\d{1,5}\b/gi, '<port>'],
  [/\b0x[0-9a-f]+\b/gi, '<hex>'],
  [/(?<=[\w$\]>])@(?=[0-9a-f]*\d)[0-9a-f]{4,16}\b/gi, '@<hex>'],
  [/\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{8,}\b/gi, '<hex>'],
  [/(?<![\w$])\d+(?:\.\d+)*/g, '<n>'],
];

/** Messages that say nothing about the failure; the stack is read instead. */
const GENERIC_MESSAGES = new Set(['failed', 'failure', 'error', 'test failed', 'assertion failed']);

/**
 * Packages and folders that hold dependencies, the runtime or test frameworks. A frame in one
 * of them is not in the repository.
 */
const VENDOR_SEGMENTS = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  '.pnpm',
  '.yarn',
  'site-packages',
  'dist-packages',
  '__pypackages__',
  '.venv',
  'venv',
  'vendor',
  '.bundle',
  'gems',
]);
const VENDOR_JAVA =
  /^(?:java|javax|jdk|sun|com\.sun|kotlin|kotlinx|scala|groovy|junit|org\.junit|org\.opentest4j|org\.testng|org\.apache\.maven|org\.gradle|worker\.org\.gradle|org\.mockito|org\.assertj|org\.hamcrest|org\.springframework|org\.spockframework|org\.codehaus\.groovy|io\.kotest|net\.bytebuddy)\./;

/** A stack frame as written, before paths are checked. */
interface RawFrame {
  readonly path?: string;
  readonly fn?: string;
  /** Java-style frame: `fn` is a qualified method and `path` a bare file name. */
  readonly java?: boolean;
  /** Text after a `file:line:` location (Go `t.Errorf`, pytest short tracebacks). */
  readonly text?: string;
}

/** Recognises one trimmed stack line from V8, Vitest, the JVM, Python, pytest, Go or Ruby. */
function parseFrame(line: string): RawFrame | undefined {
  if (line.startsWith('at ')) return v8OrJavaFrame(line.slice(3).trim());
  if (line.startsWith('❯ ')) {
    const rest = line.slice(2).trim();
    const space = rest.lastIndexOf(' ');
    const path = stripLineColumn(rest.slice(space + 1));
    if (path === undefined) return undefined;
    return space > 0 ? { path, fn: rest.slice(0, space) } : { path };
  }
  if (line.startsWith('File "')) {
    const end = line.indexOf('"', 6);
    if (end < 0 || !line.startsWith(', line ', end + 1)) return undefined;
    const fnAt = line.indexOf(', in ', end);
    return fnAt < 0 ? { path: line.slice(6, end) } : { path: line.slice(6, end), fn: line.slice(fnAt + 5) };
  }
  if (line.startsWith('file ')) {
    const at = line.indexOf(', line ');
    return at < 0 ? undefined : { path: line.slice(5, at) };
  }
  return locationFrame(line);
}

/** `at fn (path:1:2)`, `at path:1:2` or `at pkg.Class.method(File.java:12)`. */
function v8OrJavaFrame(text: string): RawFrame | undefined {
  const rest = text.startsWith('async ') ? text.slice(6) : text;
  if (!rest.endsWith(')')) {
    const path = stripLineColumn(rest);
    return path === undefined ? undefined : { path };
  }
  const open = rest.lastIndexOf(' (');
  if (open >= 0) {
    const path = stripLineColumn(rest.slice(open + 2, -1));
    return path === undefined ? undefined : { path, fn: rest.slice(0, open) };
  }
  const paren = rest.indexOf('(');
  const method = rest.slice(0, paren);
  if (paren <= 0 || /\s/.test(method) || !method.includes('.')) return undefined;
  const source = rest.slice(paren + 1, -1);
  const colon = source.indexOf(':');
  const file = colon < 0 ? source : source.slice(0, colon);
  // Drop a module or class-loader prefix such as `java.base/` or `app//`.
  const fn = method.slice(method.lastIndexOf('/') + 1);
  return /\.\w+$/.test(file) && !/\s/.test(file) ? { fn, path: file, java: true } : { fn, java: true };
}

/** `path:12`, `path:12:3`, `path:12: text`, `path:12:in 'fn'` (Ruby) or `path:12 +0x1d` (Go panics). */
function locationFrame(line: string): RawFrame | undefined {
  const start = /^[A-Za-z]:[\\/]/.test(line) ? 2 : 0;
  const colon = line.indexOf(':', start);
  if (colon <= 0 || !FILE_PATH.test(line.slice(start, colon))) return undefined;
  let end = colon + 1;
  while (isDigit(line, end)) end++;
  if (end === colon + 1) return undefined;
  const path = line.slice(0, colon);
  if (end === line.length || line[end] === ' ') return { path };
  if (line[end] !== ':') return undefined;
  let next = end + 1;
  while (isDigit(line, next)) next++;
  if (next > end + 1 && line[next] === ':') next++;
  const rest = line.slice(next).trim();
  if (rest.startsWith('in ')) return { path, fn: rest.slice(3).replace(/^[`']/, '').replace(/'$/, '') };
  return rest === '' ? { path } : { path, text: rest };
}

/** A path with no spaces that ends in a short extension. Anchored, so it backtracks only to the last dot. */
const FILE_PATH = /^[^\s:*?"<>|]+\.[A-Za-z][A-Za-z0-9]{0,5}$/;

function isDigit(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0x30 && code <= 0x39;
}

/** Removes `:line` or `:line:column`; undefined when there is no line number. */
function stripLineColumn(location: string): string | undefined {
  let value = location;
  for (let i = 0; i < 2; i++) {
    const colon = value.lastIndexOf(':');
    const suffix = value.slice(colon + 1);
    if (colon <= 0 || suffix === '' || ![...suffix].every((c) => c >= '0' && c <= '9')) break;
    value = value.slice(0, colon);
  }
  return value === location ? undefined : value;
}

/** Renders an in-repo frame, or undefined for frames outside the repository. */
function showFrame(frame: RawFrame, rootDir: string | undefined): string | undefined {
  const fn = frame.fn === undefined ? undefined : normaliseFailureText(frame.fn);
  if (frame.java === true) {
    if (fn === undefined || VENDOR_JAVA.test(fn)) return undefined;
    return frame.path === undefined ? fn : `${frame.path} in ${fn}`;
  }
  const path = frame.path === undefined ? undefined : inRepoPath(frame.path, rootDir);
  if (path === undefined) return undefined;
  return fn === undefined || fn === '' ? path : `${path} in ${fn}`;
}

/** Repository-relative path of a frame, or undefined when it is outside the repository. */
function inRepoPath(raw: string, rootDir: string | undefined): string | undefined {
  let value = raw.trim();
  if (value.startsWith('file://')) value = value.slice(7).replace(/^\/(?=[A-Za-z]:)/, '');
  const path = repoPath(value, rootDir) ?? repoPath(runnerRelative(value.replaceAll('\\', '/')), undefined);
  if (path === undefined || /[:<>]/.test(path)) return undefined;
  return path.split('/').some((segment) => VENDOR_SEGMENTS.has(segment)) ? undefined : path;
}

const RUNNER_WORK = ['/home/runner/work/', '/Users/runner/work/', '/__w/'];

/** Strips `<work>/<repo>/<repo>/` from a GitHub-hosted runner checkout path. */
function runnerRelative(path: string): string {
  const prefix = RUNNER_WORK.find((p) => path.startsWith(p)) ?? (/^[A-Za-z]:\/a\//.test(path) ? path.slice(0, 5) : undefined);
  if (prefix === undefined) return path;
  const parts = path.slice(prefix.length).split('/');
  const [repo, again] = parts;
  if (parts.length < 3 || repo !== again || repo === '_temp' || repo === '_actions') return path;
  return parts.slice(2).join('/');
}

const TRACEBACK = 'Traceback (most recent call last)';
/** testify's call-site label; its value is a `file:line` list, never the failure. */
const TESTIFY_TRACE = 'Error Trace:';
const NOISE = ['=== ', '--- ', TRACEBACK, TESTIFY_TRACE];
/** A testify continuation line: indent, a tab, spaces where a label would be, another tab. */
const TESTIFY_CONTINUATION = /^\s*\t +\t/;
/** Continuation lines of a testify `Error:` value read into the message (the message is cut anyway). */
const MAX_TESTIFY_LINES = 20;

/**
 * The first line of a stack that says what went wrong, skipping frames, Go's `=== RUN`/`--- FAIL`
 * lines, testify's `Error Trace:` and Python's traceback header. A testify `Error:` value keeps
 * its continuation lines (`expected: …`, `actual  : …`, a wrapped error), so two different
 * assertions in one file don't read the same.
 */
function stackMessage(rawLines: readonly string[], lines: readonly string[], frames: readonly (RawFrame | undefined)[]): string | undefined {
  const testify = lines.some((line) => line.startsWith(TESTIFY_TRACE));
  for (const [i, line] of lines.entries()) {
    const frame = frames[i];
    if (frame !== undefined) {
      if (frame.text !== undefined) return frame.text;
      continue;
    }
    if (line === '' || NOISE.some((prefix) => line.startsWith(prefix))) continue;
    if (!testify || !line.startsWith('Error:')) return line;
    const value = [line];
    for (let next = i + 1; next < rawLines.length && value.length <= MAX_TESTIFY_LINES; next++) {
      const raw = rawLines[next] ?? '';
      if (!TESTIFY_CONTINUATION.test(raw)) break;
      value.push(raw.trim());
    }
    return value.join(' ');
  }
  return undefined;
}

/** The exception line of a Python traceback: the last line that is not indented (frames and source lines are). */
function tracebackMessage(rawLines: readonly string[]): string | undefined {
  for (let i = rawLines.length - 1; i >= 0; i--) {
    const line = rawLines[i] ?? '';
    if (line.trim() !== '' && !/^\s/.test(line) && !line.startsWith(TRACEBACK)) return line.trim();
  }
  return undefined;
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1; // don't split a surrogate pair
  return text.slice(0, end) + '…';
}
