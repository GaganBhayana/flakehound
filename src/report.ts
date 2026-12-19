import type { FailureCluster, TestFailures } from './cluster/group.ts';
import type { FlakeReason, TestVerdict } from './stats/detect.ts';
import type { FlakeRanking, RankedTest, UnrankedTest } from './stats/rank.ts';

/** A test as the detector, ranking and clustering describe it. */
type ReportTest = TestVerdict['test'];

/** Longest test name or file path shown; longer ones are cut and end with `…`. */
export const MAX_NAME_LENGTH = 200;
/** Longest failure message or stack frame shown; longer ones are cut and end with `…`. */
export const MAX_MESSAGE_LENGTH = 300;
/** Tests listed per section when `maxTests` is not given. */
export const DEFAULT_MAX_TESTS = 10;
/** Failure modes listed per test in the weekly report when `maxClusters` is not given. */
export const DEFAULT_MAX_CLUSTERS = 3;

/** Line breaks, other control characters and bidirectional overrides and isolates: shown as spaces. */
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

/** Cuts `text` to `max` characters, ending with `…` when cut, without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/**
 * Shows untrusted text (test names, paths, failure messages) as one Markdown code span:
 * line breaks, control characters and bidirectional overrides and isolates become spaces,
 * whitespace is collapsed and the text is cut to `max` characters. Inside a code span
 * nothing is formatted, linked, or turned into an @mention or issue reference, and the
 * fence is one backtick longer than any run of backticks in the text, so the text cannot
 * end the span. In a table cell (`cell`), `|` is escaped as GFM requires. Empty text
 * shows as `(none)`. Throws a `RangeError` when `max` is not a positive whole number.
 */
export function codeSpan(text: string, max: number = MAX_MESSAGE_LENGTH, cell = false): string {
  checkLimit('max', max);
  const value = cut(text.replace(UNSAFE_CHARACTERS, ' ').replace(/\s+/g, ' ').trim(), max);
  if (value === '') return '(none)';
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : '';
  const body = cell ? value.replaceAll('|', '\\|') : value;
  return `${fence}${pad}${body}${pad}${fence}`;
}

/**
 * Formats a duration in minutes for people: `0 min`, `under 1 min`, one decimal below
 * 10 minutes (`2.5 min`), whole minutes below an hour, then hours and minutes (`3 h 5 min`).
 */
export function formatMinutes(minutes: number): string {
  if (!(minutes > 0)) return '0 min';
  if (minutes < 1) return 'under 1 min';
  if (minutes < 9.95) return `${(Math.round(minutes * 10) / 10).toString()} min`;
  const total = Math.round(minutes);
  if (total < 60) return `${total} min`;
  const rest = total % 60;
  return rest === 0 ? `${Math.floor(total / 60)} h` : `${Math.floor(total / 60)} h ${rest} min`;
}

/** Why the detector called a test flaky, in words. */
const REASON_TEXT: Record<FlakeReason, string> = {
  'same-sha': 'passed and failed on the same commit',
  'flip-rate': 'often switches between passing and failing',
  failing: 'fails most runs',
  'no-failures': 'never failed',
  'rare-failures': 'rarely fails',
  recovered: 'failed before, now passes',
  'too-few-runs': 'too few runs to judge',
};

/** Short form of {@link REASON_TEXT} for table cells. */
const REASON_SHORT: Partial<Record<FlakeReason, string>> = { 'same-sha': 'same commit', 'flip-rate': 'flip rate' };

/** The test's name, with its file when known. */
function testLabel(test: ReportTest, cell = false): string {
  const name = codeSpan(test.name, MAX_NAME_LENGTH, cell);
  return test.file === undefined ? name : `${name} in ${codeSpan(test.file, MAX_NAME_LENGTH, cell)}`;
}

function key(repo: string, id: string): string {
  return JSON.stringify([repo, id]);
}

function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function checkLimit(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive whole number, got ${String(value)}`);
}

/** `- …and N more.` when `shown` of `total` items are listed. */
function more(total: number, shown: number): string[] {
  return total > shown ? [`- …and ${total - shown} more.`] : [];
}

/** The most frequent failure mode, shown as its normalised message. */
function topMessage(failures: TestFailures): string {
  const message = failures.clusters[0]?.message ?? '';
  return message.trim() === '' ? 'no failure message' : codeSpan(message);
}

/** Input for {@link renderPrSummary}. */
export interface PrSummaryInput {
  /** The failed tests of the pull request's run, as `groupFailures` returns them for that run's results. */
  readonly failures: readonly TestFailures[];
  /** `detectFlaky` verdicts from the history before this run. */
  readonly verdicts: readonly TestVerdict[];
}

/** Options for {@link renderPrSummary}. */
export interface PrSummaryOptions {
  /** Most tests listed per section; the rest are counted. A positive whole number. */
  readonly maxTests?: number;
}

/** The PR comment and the counts behind it. */
export interface PrSummary {
  readonly markdown: string;
  /** Failed tests already labelled flaky. */
  readonly knownFlaky: number;
  /** Failed tests not labelled flaky (new failures, broken or unknown tests). */
  readonly other: number;
  /** True when at least one test failed and every failed test is known to be flaky. */
  readonly safeToRerun: boolean;
}

/**
 * Renders the Markdown summary for a pull request's failed run: which failed tests are
 * already known to be flaky (with why and how often they failed before) and which are not.
 * The heading says "safe to rerun" only when every failed test is known flaky. Tests are
 * matched to verdicts by repository and id and listed in the order of `failures`. All test
 * names, paths and messages are shown as code spans, so they cannot add formatting, links or
 * mentions. Throws a `RangeError` for an invalid `maxTests`.
 */
export function renderPrSummary(input: PrSummaryInput, options: PrSummaryOptions = {}): PrSummary {
  const { maxTests = DEFAULT_MAX_TESTS } = options;
  checkLimit('maxTests', maxTests);
  const verdicts = new Map(input.verdicts.map((verdict) => [key(verdict.repo, verdict.test.id), verdict]));
  const flaky: [TestFailures, TestVerdict][] = [];
  const other: [TestFailures, TestVerdict | undefined][] = [];
  for (const failures of input.failures) {
    const verdict = verdicts.get(key(failures.repo, failures.test.id));
    if (verdict?.label === 'flaky') flaky.push([failures, verdict]);
    else other.push([failures, verdict]);
  }

  const lines: string[] = [];
  if (input.failures.length === 0) {
    lines.push('### FlakeHound: no failed tests', '', 'No test failed in this run.');
  } else if (other.length === 0) {
    lines.push(
      '### FlakeHound: known flaky tests, safe to rerun',
      '',
      `${input.failures.length === 1 ? 'The failed test is' : `All ${input.failures.length} failed tests are`} known to be flaky, so this failure is probably not caused by this change. Re-running the failed jobs should pass.`,
    );
  } else {
    lines.push(
      `### FlakeHound: ${plural(other.length, 'failed test is', 'failed tests are')} not known to be flaky`,
      '',
      flaky.length === 0
        ? 'None of the failed tests is known to be flaky; these failures may come from this change.'
        : `${plural(flaky.length, 'failed test is', 'failed tests are')} known to be flaky, but ${other.length === 1 ? 'the other one' : 'the others'} may come from this change.`,
    );
  }

  if (other.length > 0) {
    lines.push('', `**Not known to be flaky (${other.length})**`, '');
    for (const [failures, verdict] of other.slice(0, maxTests)) {
      const note = verdict?.label === 'broken' ? ' (already failing before this run)' : '';
      lines.push(`- ${testLabel(failures.test)}${note}: ${topMessage(failures)}`);
    }
    lines.push(...more(other.length, maxTests));
  }
  if (flaky.length > 0) {
    lines.push('', `**Known flaky (${flaky.length})**`, '');
    for (const [failures, verdict] of flaky.slice(0, maxTests)) {
      lines.push(
        `- ${testLabel(failures.test)}: ${REASON_TEXT[verdict.reason]}; failed ${verdict.failures} of ${plural(verdict.runs, 'run')}. This run: ${topMessage(failures)}`,
      );
    }
    lines.push(...more(flaky.length, maxTests));
  }
  return { markdown: `${lines.join('\n')}\n`, knownFlaky: flaky.length, other: other.length, safeToRerun: input.failures.length > 0 && other.length === 0 };
}

/** Input for {@link renderWeeklyReport}. Entries for other repositories are ignored. */
export interface WeeklyReportInput {
  /** `owner/name`. */
  readonly repo: string;
  /** First and last day of the period, `YYYY-MM-DD`. */
  readonly from: string;
  readonly to: string;
  /** `detectFlaky` verdicts over the period. */
  readonly verdicts: readonly TestVerdict[];
  /** `rankFlaky` over those verdicts. */
  readonly ranking: FlakeRanking;
  /** `groupFailures` over the same observations. */
  readonly failures: readonly TestFailures[];
}

/** Options for {@link renderWeeklyReport}. */
export interface WeeklyReportOptions {
  /** Most tests listed per section; the rest are counted. A positive whole number. */
  readonly maxTests?: number;
  /** Most failure modes listed per test; the rest are counted. A positive whole number. */
  readonly maxClusters?: number;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar day written `YYYY-MM-DD`. */
function isDay(value: string): boolean {
  const match = DAY.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function clusterLine(cluster: FailureCluster): string {
  const where = cluster.frames[0] === undefined ? '' : ` at ${codeSpan(cluster.frames[0])}`;
  return `  - ${cluster.count}× ${codeSpan(cluster.message)}${where}, last seen ${cluster.lastSeen.slice(0, 10)}`;
}

function rankedRow(test: RankedTest, index: number): string {
  const why = REASON_SHORT[test.reason] ?? test.reason;
  return `| ${index + 1} | ${testLabel(test.test, true)} | ${why} | ${test.failures} of ${test.runs} | ${formatMinutes(test.impactMinutes)} | ${formatMinutes(test.wastedMinutes)} |`;
}

function failureModes(tests: readonly (RankedTest | UnrankedTest)[], failures: ReadonlyMap<string, TestFailures>, maxTests: number, maxClusters: number): string[] {
  const lines: string[] = [];
  for (const test of tests.slice(0, maxTests)) {
    const found = failures.get(key(test.repo, test.test.id));
    if (found === undefined || found.clusters.length === 0) continue;
    lines.push(`- ${testLabel(test.test)}: ${plural(found.clusters.length, 'failure mode')}`);
    lines.push(...found.clusters.slice(0, maxClusters).map(clusterLine));
    if (found.clusters.length > maxClusters) lines.push(`  - …and ${found.clusters.length - maxClusters} more.`);
  }
  return lines.length === 0 ? [] : ['', '## Failure modes', '', ...lines];
}

/**
 * Renders the weekly Markdown report for one repository: totals (flaky and broken tests,
 * jobs failed by flaky tests and the CI time they wasted), flaky tests by impact as a table,
 * flaky tests without job timings, the main failure modes of the listed tests, and broken
 * tests (highest failure rate first). Order follows the ranking; sections without entries are left out. All test names,
 * paths and messages are shown as code spans. Wasted-time totals come from `ranking` and so
 * cover every repository in it; pass a ranking of this repository's observations.
 * Throws a `RangeError` for invalid limits, a malformed day or `from` after `to`.
 */
export function renderWeeklyReport(input: WeeklyReportInput, options: WeeklyReportOptions = {}): string {
  const { maxTests = DEFAULT_MAX_TESTS, maxClusters = DEFAULT_MAX_CLUSTERS } = options;
  checkLimit('maxTests', maxTests);
  checkLimit('maxClusters', maxClusters);
  if (!isDay(input.from) || !isDay(input.to)) throw new RangeError('from and to must be days written YYYY-MM-DD');
  if (input.from > input.to) throw new RangeError(`from (${input.from}) is after to (${input.to})`);

  const { repo, ranking } = input;
  const ranked = ranking.ranked.filter((test) => test.repo === repo);
  const unranked = ranking.unranked.filter((test) => test.repo === repo);
  const broken = input.verdicts
    .filter((verdict) => verdict.repo === repo && verdict.label === 'broken')
    .sort((a, b) => b.failureRate - a.failureRate || (a.test.id < b.test.id ? -1 : a.test.id > b.test.id ? 1 : 0));
  const failures = new Map(input.failures.filter((f) => f.repo === repo).map((f) => [key(f.repo, f.test.id), f]));
  const flakyCount = ranked.length + unranked.length;

  const lines = [`# FlakeHound weekly report for ${codeSpan(repo, MAX_NAME_LENGTH)}`, '', `${input.from} to ${input.to}`, ''];
  if (flakyCount === 0 && broken.length === 0) {
    lines.push('No flaky or broken tests found in this period.');
    return `${lines.join('\n')}\n`;
  }
  const untimed = ranking.untimedFailedJobs > 0 ? ` (${plural(ranking.untimedFailedJobs, 'job')} without a known duration not counted)` : '';
  lines.push(
    `- Flaky tests: ${flakyCount}`,
    `- Broken tests: ${broken.length}`,
    `- Jobs failed by flaky tests: ${ranking.failedJobs}`,
    `- CI time wasted on those jobs: ${formatMinutes(ranking.wastedMinutes)}${untimed}`,
  );

  if (ranked.length > 0) {
    lines.push('', '## Flaky tests by impact', '', '| # | Test | Why | Failed runs | Impact | Wasted |', '| ---: | --- | --- | --- | ---: | ---: |');
    lines.push(...ranked.slice(0, maxTests).map(rankedRow));
    if (ranked.length > maxTests) lines.push('', `…and ${ranked.length - maxTests} more.`);
    lines.push('', 'Impact is the lower bound of the failure rate × runs × the median job time; wasted time is the time of the jobs these tests failed.');
  }
  if (unranked.length > 0) {
    lines.push('', '## Flaky tests without job timings', '');
    for (const test of unranked.slice(0, maxTests)) {
      lines.push(`- ${testLabel(test.test)}: ${REASON_TEXT[test.reason]}; failed ${test.failures} of ${plural(test.runs, 'run')}`);
    }
    lines.push(...more(unranked.length, maxTests));
  }
  lines.push(...failureModes([...ranked.slice(0, maxTests), ...unranked.slice(0, maxTests)], failures, maxTests * 2, maxClusters));
  if (broken.length > 0) {
    lines.push('', '## Broken tests', '');
    for (const verdict of broken.slice(0, maxTests)) {
      lines.push(`- ${testLabel(verdict.test)}: failed ${verdict.failures} of ${plural(verdict.runs, 'run')}, last run ${verdict.lastSeen.slice(0, 10)}`);
    }
    lines.push(...more(broken.length, maxTests));
  }
  return `${lines.join('\n')}\n`;
}
