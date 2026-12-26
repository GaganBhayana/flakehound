import { isSticky, upsertStickyComment, type GitHubRest } from 'forge-core/github';
import { ok, type ForgeError, type Result } from 'forge-core';
import { groupFailures } from '../cluster/group.ts';
import type { Observation, RunMeta } from '../model.ts';
import { renderPrSummary, type PrSummary } from '../report.ts';
import { detectFlaky, type DetectOptions } from '../stats/detect.ts';
import type { ResultStore } from '../store/types.ts';

/** First line of FlakeHound's sticky PR comment. */
export const PR_COMMENT_MARKER = '<!-- flakehound:pr-summary -->';
/** Days of history read before the run when `historyDays` is not given. */
export const DEFAULT_HISTORY_DAYS = 30;
/** How long after the triggering upload other jobs of the same run attempt are still counted. */
export const RUN_SPAN_MS = 6 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** `GITHUB_REF_NAME` of a `pull_request` run: `<number>/merge`. */
const PR_REF = /^([1-9][0-9]{0,9})\/merge$/;

/** What the detector job needs. */
export interface DetectJobDeps {
  readonly store: ResultStore;
  /** forge-core REST client authenticated as the repository's installation. */
  readonly rest: GitHubRest;
  /** Login of the app's bot user, such as `flakehound[bot]`; only its comments are updated. */
  readonly botLogin: string;
  readonly historyDays?: number;
  readonly detect?: DetectOptions;
}

/**
 * What the job did:
 * - `no-pr`: the run was not for a pull request (a push or schedule run);
 * - `no-failures`: no test failed in this run attempt;
 * - `not-flaky`: some failure is not known to be flaky and there was no comment to correct;
 * - `created`, `updated`, `unchanged`: the sticky comment's fate.
 */
export type DetectAction = 'no-pr' | 'no-failures' | 'not-flaky' | 'created' | 'updated' | 'unchanged';

/** Outcome of {@link runDetectJob}. */
export interface DetectJobOutcome {
  readonly action: DetectAction;
  readonly pullRequest?: number;
  readonly summary?: PrSummary;
}

/** The pull request number of a `pull_request` run's ref name (`123/merge`), if it is one. */
export function pullRequestOf(branch: string): number | undefined {
  const match = PR_REF.exec(branch);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function sameAttempt(a: RunMeta, b: RunMeta): boolean {
  return a.runId === b.runId && a.attempt === b.attempt;
}

/**
 * Runs after an upload is stored. Reads the repository's recent history, labels tests with
 * `detectFlaky` using only results from before this run attempt and from other refs than this
 * pull request's (so a test the change itself made flaky is not "known flaky"), groups this attempt's failures
 * with `groupFailures`, and when the run is for a pull request and every failed test is known
 * flaky, creates or updates one sticky comment ("known flaky, safe to rerun"). When a failure is
 * not known flaky, no comment is created, but an existing FlakeHound comment is updated so it does
 * not keep saying "safe to rerun". GitHub errors are returned, never thrown.
 */
export async function runDetectJob(meta: RunMeta, deps: DetectJobDeps): Promise<Result<DetectJobOutcome, ForgeError>> {
  const pullRequest = pullRequestOf(meta.branch);
  if (pullRequest === undefined) return ok({ action: 'no-pr' });

  const at = Date.parse(meta.startedAt);
  const days = deps.historyDays ?? DEFAULT_HISTORY_DAYS;
  const window = { from: new Date(at - days * DAY_MS).toISOString(), to: new Date(at + RUN_SPAN_MS).toISOString() };
  const observations = await deps.store.history({ repo: meta.repo, window });
  const current: Observation[] = [];
  const before: Observation[] = [];
  for (const o of observations) {
    if (sameAttempt(o.meta, meta)) current.push(o);
    // The pull request's own runs are not evidence: flakiness the change introduced is not "known".
    else if (o.meta.startedAt <= meta.startedAt && o.meta.branch !== meta.branch) before.push(o);
  }

  const failures = groupFailures(current);
  if (failures.length === 0) return ok({ action: 'no-failures', pullRequest });
  const summary = renderPrSummary({ failures, verdicts: detectFlaky(before, deps.detect) });

  const [owner = '', repo = ''] = meta.repo.split('/');
  const pr = { owner, repo, number: pullRequest };
  if (!summary.safeToRerun) {
    const comments = await deps.rest.listIssueComments(pr, pullRequest);
    if (!comments.ok) return comments;
    if (!comments.value.some((c) => isSticky(c, PR_COMMENT_MARKER, deps.botLogin))) return ok({ action: 'not-flaky', pullRequest, summary });
  }
  const posted = await upsertStickyComment(deps.rest, pr, PR_COMMENT_MARKER, summary.markdown, { author: deps.botLogin });
  if (!posted.ok) return posted;
  return ok({ action: posted.value.action, pullRequest, summary });
}
