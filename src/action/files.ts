import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Longest list of patterns accepted. */
export const MAX_PATTERNS = 20;
/** Most directory entries looked at before the search stops. */
export const MAX_WALK_ENTRIES = 100_000;
/** Deepest folder level searched below the workspace. */
export const MAX_DEPTH = 32;
/** Folders never searched: they hold dependencies or Git data, not the job's reports. */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules']);

/** Why a matching path was not uploaded. */
export type SkipReason =
  | 'symlink'
  | 'not-a-file'
  | 'bad-name'
  | 'too-large'
  | 'empty'
  | 'max-files'
  | 'max-bytes'
  | 'not-utf8'
  | 'unreadable';

/** A matching path that was left out, with the reason. */
export interface SkippedFile {
  readonly path: string;
  readonly reason: SkipReason;
}

/** One report read from the workspace. */
export interface FoundFile {
  /** Workspace-relative path with `/` separators. */
  readonly path: string;
  readonly xml: string;
  readonly bytes: number;
}

/** Limits for {@link collectReports}. */
export interface CollectLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
  /** Largest single file, in bytes. */
  readonly maxFileBytes: number;
  /** Longest workspace-relative path. */
  readonly maxNameLength: number;
}

/** Outcome of {@link collectReports}. */
export interface CollectResult {
  readonly files: readonly FoundFile[];
  readonly skipped: readonly SkippedFile[];
  /** True when the search stopped at {@link MAX_WALK_ENTRIES}. */
  readonly walkLimitHit: boolean;
}

const BAD_NAME = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * Checks one glob pattern: workspace-relative, `/`-separated, no `..` segment, no `!`
 * negation. Returns a problem or undefined.
 */
export function patternProblem(pattern: string): string | undefined {
  if (pattern === '') return 'is empty';
  if (pattern.length > 200) return 'is longer than 200 characters';
  if (BAD_NAME.test(pattern)) return 'contains control characters';
  if (pattern.startsWith('/') || /^[A-Za-z]:/.test(pattern) || pattern.includes('\\')) return 'must be a relative path with / separators';
  if (pattern.startsWith('!')) return 'must not be a negation (!)';
  if (pattern.split('/').some((part) => part === '..' || part === '.')) return 'must not contain . or .. segments';
  return undefined;
}

/**
 * Turns a glob into a regular expression over workspace-relative paths. `**` as a whole
 * segment matches any number of folders, `*` any run of characters within a segment and
 * `?` one character. Everything else matches itself.
 */
export function globToRegExp(pattern: string): RegExp {
  const parts = pattern.split('/');
  let source = '';
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (part === '**') {
      source += last ? '.*' : '(?:[^/]*/)*';
      return;
    }
    for (const ch of part) {
      if (ch === '*') source += '[^/]*';
      else if (ch === '?') source += '[^/]';
      else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    if (!last) source += '/';
  });
  return new RegExp(`^${source}$`, 'u');
}

/**
 * Finds the files under `root` whose relative path matches one of `patterns` and reads them
 * as UTF-8, within the limits. Symbolic links are never followed: a matching link is skipped
 * as `symlink`, a linked folder is not entered, and files are opened with `O_NOFOLLOW`. Only
 * paths found by walking down from `root` are read, so nothing outside it can be. `.git` and
 * `node_modules` are not searched. Empty or whitespace-only files are skipped as `empty`. Files
 * are taken in path order until a cap is reached.
 */
export async function collectReports(root: string, patterns: readonly string[], limits: CollectLimits): Promise<CollectResult> {
  const regexps = patterns.map(globToRegExp);
  const matches = (path: string): boolean => regexps.some((re) => re.test(path));
  const candidates: string[] = [];
  const skipped: SkippedFile[] = [];
  let seen = 0;
  let walkLimitHit = false;
  const queue: { dir: string; rel: string; depth: number }[] = [{ dir: root, rel: '', depth: 0 }];
  while (queue.length > 0 && !walkLimitHit) {
    const { dir, rel, depth } = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++seen > MAX_WALK_ENTRIES) {
        walkLimitHit = true;
        break;
      }
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name) && depth < MAX_DEPTH) queue.push({ dir: join(dir, entry.name), rel: path, depth: depth + 1 });
      } else if (matches(path)) {
        if (entry.isSymbolicLink()) skipped.push({ path, reason: 'symlink' });
        else if (!entry.isFile()) skipped.push({ path, reason: 'not-a-file' });
        else if (BAD_NAME.test(path) || path.length > limits.maxNameLength) skipped.push({ path, reason: 'bad-name' });
        else candidates.push(path);
      }
    }
  }
  candidates.sort();
  const files: FoundFile[] = [];
  let total = 0;
  for (const path of candidates) {
    if (files.length >= limits.maxFiles) {
      skipped.push({ path, reason: 'max-files' });
      continue;
    }
    const read = await readReport(join(root, ...path.split('/')), limits.maxFileBytes);
    if ('reason' in read) {
      skipped.push({ path, reason: read.reason });
    } else if (total + read.bytes > limits.maxBytes) {
      skipped.push({ path, reason: 'max-bytes' });
    } else {
      total += read.bytes;
      files.push({ path, xml: read.xml, bytes: read.bytes });
    }
  }
  return { files, skipped, walkLimitHit };
}

async function readReport(file: string, maxFileBytes: number): Promise<{ xml: string; bytes: number } | { reason: SkipReason }> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    return { reason: (error as NodeJS.ErrnoException).code === 'ELOOP' ? 'symlink' : 'unreadable' };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { reason: 'not-a-file' };
    if (stat.size > maxFileBytes) return { reason: 'too-large' };
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    const bytes = buffer.subarray(0, bytesRead);
    let xml: string;
    try {
      xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { reason: 'not-utf8' };
    }
    // An empty report (a crashed test run) would make parseUpload refuse the whole upload.
    return xml.trim() === '' ? { reason: 'empty' } : { xml, bytes: bytesRead };
  } catch {
    return { reason: 'unreadable' };
  } finally {
    await handle.close();
  }
}
