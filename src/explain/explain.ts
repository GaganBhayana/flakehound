import type { ForgeError } from 'forge-core';
import { asUntrustedData, completeJson, neutraliseUntrusted, UNTRUSTED_DATA_SYSTEM_NOTE, withBudget } from 'forge-core/llm';
import type { BudgetLedger, CompletionRequest, JsonOutputIssue, LlmProvider } from 'forge-core/llm';
import { array, enumOf, number, object, string } from 'forge-core/schema';
import type { FailureCluster, TestFailures } from '../cluster/group.ts';
import type { TestResult } from '../junit/normalise.ts';

/** Likely causes of a flaky failure. A closed list, so a model answer cannot add its own. */
export const CAUSE_CATEGORIES = ['timing', 'ordering', 'shared-state', 'network', 'randomness', 'resource', 'unknown'] as const;
/** One of {@link CAUSE_CATEGORIES}. */
export type CauseCategory = (typeof CAUSE_CATEGORIES)[number];

/** Most failure samples put in the prompt; later ones are left out. */
export const MAX_PROMPT_SAMPLES = 5;
/** Characters of one sample (message and stack) put in the prompt, after neutralising. */
export const MAX_SAMPLE_CHARS = 4_000;
/** Characters of the test source put in the prompt, after neutralising. */
export const MAX_SOURCE_CHARS = 8_000;
/** Characters of each of the test's suite, name and file put in the prompt, after neutralising. */
export const MAX_NAME_CHARS = 300;
/** Output tokens asked for. */
export const EXPLAIN_MAX_OUTPUT_TOKENS = 512;
/** Most evidence quotes kept. */
export const MAX_EVIDENCE = 5;
/** Quotes with fewer non-space characters than this are too vague to check, so they are dropped. */
export const MIN_QUOTE_CHARS = 4;
const MAX_QUOTE_CHARS = 300;

/** The failure text of one failed or errored result. Untrusted. */
export type FailureText = Pick<TestResult, 'message' | 'stack'>;

/** What to explain: one failure mode of one test. */
export interface ExplainInput {
  readonly repo: string;
  readonly test: TestFailures['test'];
  readonly cluster: FailureCluster;
  /** Failure texts of this cluster, latest first, as stored. Untrusted. */
  readonly samples: readonly FailureText[];
  /** Source of the test file, read inside the user's Actions. Untrusted. */
  readonly source?: string;
}

/** A quote from a failure sample backing the explanation. */
export interface ExplanationEvidence {
  /** 1-based number of the sample the quote is in, among those sent. */
  readonly sample: number;
  /** The quote, trimmed, as found in the sample the model was shown. Untrusted. */
  readonly quote: string;
}

/** A validated explanation of one cluster. */
export interface FailureExplanation {
  /** {@link explanationKey} of the cluster. */
  readonly key: string;
  readonly category: CauseCategory;
  /** From 0 to 1, as the model gave it. */
  readonly confidence: number;
  /** Quotes found in the sample they name, at most {@link MAX_EVIDENCE}, each once. */
  readonly evidence: readonly ExplanationEvidence[];
  /** Quotes left out because they are not in the sample they name (or name a sample not sent). */
  readonly droppedQuotes: number;
}

/**
 * Outcome of {@link explainCluster}. `skipped` makes no call. A failure's `message` is fixed
 * text plus counts and schema paths; it never quotes the answer, the samples or the source.
 * A failure's `attempts` and `costUsd` are the answers received and paid for this cluster
 * before it failed; they are absent when none was (or the provider threw), so a failed
 * cluster that cost money never looks free.
 */
export type ExplainOutcome =
  | { readonly status: 'ok'; readonly explanation: FailureExplanation; readonly model: string; readonly attempts: number; readonly costUsd: number }
  | { readonly status: 'skipped'; readonly reason: 'already-explained' | 'no-samples' }
  | {
      readonly status: 'failed';
      readonly reason: 'budget' | 'provider' | 'invalid-answer';
      readonly message: string;
      readonly attempts?: number;
      readonly costUsd?: number;
    };

/** Options for {@link explainCluster}. */
export interface ExplainOptions {
  /** The model backend. */
  readonly provider: LlmProvider;
  /** The run's budget; every request, repairs included, is reserved and recorded here. */
  readonly ledger: BudgetLedger;
  /** {@link explanationKey}s of clusters explained before; these are skipped with no call. */
  readonly explained?: ReadonlySet<string>;
  /** Repair turns after an invalid answer, 0–10. Defaults to 1. */
  readonly maxRepairs?: number;
  /** Fence id for `asUntrustedData`. Only for tests; random by default. */
  readonly nonce?: string;
}

const ANSWER = object({
  category: enumOf(CAUSE_CATEGORIES),
  confidence: number({ min: 0, max: 1 }),
  evidence: array(
    object({ sample: number({ int: true, min: 1, max: MAX_PROMPT_SAMPLES }), quote: string({ min: 1, max: MAX_QUOTE_CHARS }) }),
    { max: 10 },
  ),
});

const SYSTEM = [
  'You explain why a test in a CI system fails only some of the time.',
  UNTRUSTED_DATA_SYSTEM_NOTE,
  'Pick the most likely cause category: "timing" (timeouts, races, sleeps, clocks), "ordering" (depends on test or event order), ' +
    '"shared-state" (globals, files, databases or caches left by other tests), "network" (connections, DNS, external services), ' +
    '"randomness" (random data or seeds), "resource" (memory, CPU, disk, ports, file handles), or "unknown" when the samples do not say.',
  'Answer with one JSON object and nothing else, with exactly these keys:',
  '{"category": string, "confidence": number, "evidence": [{"sample": number, "quote": string}]}',
  '"confidence": from 0 to 1. "evidence": up to 5 short quotes, each copied exactly from one line of one failure sample, ' +
    'with that sample\'s number. Quote only the failure samples, never the test source.',
].join('\n');

/** Identifies a cluster across runs: repository, test id and signature key. */
export function explanationKey(input: Pick<ExplainInput, 'repo' | 'test' | 'cluster'>): string {
  return JSON.stringify([input.repo, input.test.id, input.cluster.key]);
}

/**
 * Asks a model for the likely cause of one failure mode (a new cluster) of a flaky test.
 *
 * A cluster whose {@link explanationKey} is in `explained` is skipped with no call, so only
 * new clusters cost anything; so is one with no failure text. The prompt holds up to
 * {@link MAX_PROMPT_SAMPLES} non-blank samples, each cut to {@link MAX_SAMPLE_CHARS}, the test
 * source cut to {@link MAX_SOURCE_CHARS} and the test's names, each fenced with forge-core's
 * `asUntrustedData` in the user message. Texts are neutralised (`neutraliseUntrusted`) before
 * they are cut, so NFKC expansion cannot grow them past the caps. Every request goes through `ledger`, so a call it
 * cannot afford is never sent. The answer is read and checked against a schema by forge-core's
 * `completeJson` (closed category list, confidence from 0 to 1), which asks again up to
 * `maxRepairs` times. Evidence is kept only when its quote, trimmed, has no line break, has at
 * least {@link MIN_QUOTE_CHARS} non-space characters and is an exact substring of the sample it
 * names as the model was shown it (neutralised and cut); other whitespace must match exactly.
 * Expected failures (budget refused, provider error or throw, no valid answer) come back as a
 * `failed` outcome; only a `maxRepairs` outside 0–10 (checked before anything else) or an
 * invalid `nonce` throws.
 */
export async function explainCluster(input: ExplainInput, options: ExplainOptions): Promise<ExplainOutcome> {
  const maxRepairs = options.maxRepairs ?? 1;
  if (!Number.isInteger(maxRepairs) || maxRepairs < 0 || maxRepairs > 10) {
    throw new RangeError(`maxRepairs must be an integer from 0 to 10, got ${String(maxRepairs)}`);
  }
  const key = explanationKey(input);
  if (options.explained?.has(key) === true) return { status: 'skipped', reason: 'already-explained' };
  const sent = promptSamples(input.samples);
  if (sent.length === 0) return { status: 'skipped', reason: 'no-samples' };

  const request = buildExplainRequest(input, sent, options.nonce);
  let completion;
  try {
    completion = await completeJson(withBudget(options.provider, options.ledger), request, ANSWER, { maxRepairs });
  } catch {
    return { status: 'failed', reason: 'provider', message: 'the model provider threw an error' };
  }
  if (!completion.ok) return failure(completion.error);

  const { value, model, attempts, costUsd } = completion.value;
  const evidence: ExplanationEvidence[] = [];
  const seen = new Set<string>();
  let droppedQuotes = 0;
  for (const item of value.evidence) {
    const quote = item.quote.trim();
    const sample = sent[item.sample - 1];
    if (sample === undefined || !quoteFound(sample, quote)) {
      droppedQuotes += 1;
      continue;
    }
    const id = JSON.stringify([item.sample, quote]);
    if (evidence.length >= MAX_EVIDENCE || seen.has(id)) continue;
    seen.add(id);
    evidence.push({ sample: item.sample, quote });
  }
  const explanation = { key, category: value.category, confidence: value.confidence, evidence, droppedQuotes };
  return { status: 'ok', explanation, model, attempts, costUsd };
}

/**
 * The texts sent as samples: each non-blank sample's message and stack (the stack alone when
 * it already contains the message, as `Error: <message>` stacks do), neutralised, trimmed and
 * cut to {@link MAX_SAMPLE_CHARS}, at most {@link MAX_PROMPT_SAMPLES}.
 */
export function promptSamples(samples: readonly FailureText[]): string[] {
  const texts: string[] = [];
  for (const { message = '', stack = '' } of samples) {
    if (texts.length >= MAX_PROMPT_SAMPLES) break;
    const text = message.trim() !== '' && !stack.includes(message.trim()) ? `${message}\n${stack}` : stack;
    const sent = cutNeutralised(text, MAX_SAMPLE_CHARS);
    if (sent !== '') texts.push(sent);
  }
  return texts;
}

/** The completion request: fixed instructions as the system prompt, every input text fenced in one user message. */
export function buildExplainRequest(input: ExplainInput, samples: readonly string[], nonce?: string): CompletionRequest {
  const fence = (label: string, text: string): string => asUntrustedData(label, text, nonce === undefined ? {} : { nonce });
  const { suite, name, file } = input.test;
  const names = [`suite: ${cutNeutralised(suite, MAX_NAME_CHARS)}`, `name: ${cutNeutralised(name, MAX_NAME_CHARS)}`];
  if (file !== undefined) names.push(`file: ${cutNeutralised(file, MAX_NAME_CHARS)}`);
  const parts = [
    `Explain why this test fails intermittently. This failure mode was seen ${input.cluster.count} times; ` +
      `${samples.length} failure samples follow, numbered from 1, then the test source if available.`,
    fence('test', names.join('\n')),
    ...samples.map((text, index) => fence(`sample ${index + 1}`, text)),
  ];
  const full = input.source === undefined ? '' : neutraliseUntrusted(input.source);
  if (full.trim() !== '') {
    const source = clip(full, MAX_SOURCE_CHARS);
    parts.push(fence('test source', source.length < full.length ? `${source}\n[cut by FlakeHound]` : source));
  }
  return { system: SYSTEM, messages: [{ role: 'user', content: parts.join('\n\n') }], maxTokens: EXPLAIN_MAX_OUTPUT_TOKENS, json: true };
}

/** True when the trimmed `quote` is on one line of `sample` as the model saw it. */
function quoteFound(sample: string, quote: string): boolean {
  if (/[\n\r\u2028\u2029]/.test(quote) || quote.replace(/\s/g, '').length < MIN_QUOTE_CHARS) return false;
  // `sample` is already neutralised; neutralising again is what the fence does, so this is the text shown.
  return neutraliseUntrusted(sample).includes(quote);
}

/**
 * The `failed` outcome for a `completeJson` error, naming the first issue's path and code, never
 * its text, with what earlier answers spent (`details` after an invalid answer, `details.completeJson`
 * for a provider or budget error after a paid attempt).
 */
function failure(error: ForgeError): ExplainOutcome {
  const issues = error.details['issues'];
  const invalid = error.code === 'INVALID_INPUT' && Array.isArray(issues);
  const spent = spend(invalid ? error.details : error.details['completeJson']);
  if (error.code === 'BUDGET_EXCEEDED') return { status: 'failed', reason: 'budget', message: 'the run budget refused the call', ...spent };
  if (!invalid) return { status: 'failed', reason: 'provider', message: `the model provider failed (${error.code})`, ...spent };
  const attempts = spent.attempts ?? 0;
  const first = issues[0] as JsonOutputIssue | undefined;
  const why =
    first === undefined || first.code === 'invalid_json'
      ? 'is not JSON'
      : first.code === 'truncated'
        ? 'was cut off at the output token limit'
        : `does not match the explanation shape (${first.code}${first.path === '' ? '' : ` at ${first.path}`})`;
  return { status: 'failed', reason: 'invalid-answer', message: `the answer ${why} after ${attempts} attempt(s)`, ...spent };
}

/** `attempts` and `costUsd` from `completeJson` error details, when it reports a paid attempt. */
function spend(details: unknown): { attempts?: number; costUsd?: number } {
  if (typeof details !== 'object' || details === null) return {};
  const { attempts, costUsd } = details as { attempts?: unknown; costUsd?: unknown };
  if (!Number.isSafeInteger(attempts) || (attempts as number) < 1) return {};
  return { attempts: attempts as number, ...(typeof costUsd === 'number' && Number.isFinite(costUsd) ? { costUsd } : {}) };
}

/** Neutralises untrusted text as the fence will, trims it, then cuts it to `max`, so the cap holds in the prompt. */
function cutNeutralised(text: string, max: number): string {
  return clip(neutraliseUntrusted(text).trim(), max);
}

/** Cuts text to `max` UTF-16 units without leaving half a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max);
}
