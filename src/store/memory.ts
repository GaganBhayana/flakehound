import type { TestResult } from '../junit/normalise.ts';
import type { Observation, RunMeta } from '../model.ts';
import { checkWindow, uploadKeyOf, type AppendResult, type HistoryQuery, type ResultStore, type ShaQuery } from './types.ts';

interface RepoData {
  readonly keys: Set<string>;
  readonly observations: Observation[];
}

/** An in-memory {@link ResultStore} for tests and single-process use. Keeps everything; no limit. */
export function createMemoryStore(): ResultStore {
  const repos = new Map<string, RepoData>();
  const repoData = (repo: string): RepoData => {
    let data = repos.get(repo);
    if (!data) {
      data = { keys: new Set(), observations: [] };
      repos.set(repo, data);
    }
    return data;
  };

  return {
    async append(meta: RunMeta, results: readonly TestResult[]): Promise<AppendResult> {
      const data = repoData(meta.repo);
      const key = uploadKeyOf(meta);
      if (data.keys.has(key)) return { stored: false, results: 0 };
      data.keys.add(key);
      for (const result of results) data.observations.push({ meta, result });
      return { stored: true, results: results.length };
    },

    async history(query: HistoryQuery): Promise<Observation[]> {
      const { from, to } = checkWindow(query.window);
      const ids = query.testIds ? new Set(query.testIds) : undefined;
      const hits = (repos.get(query.repo)?.observations ?? []).filter((o) => {
        const at = Date.parse(o.meta.startedAt);
        return at >= from && at < to && (!ids || ids.has(o.result.id));
      });
      // Array.prototype.sort is stable, so equal start times keep upload order.
      return hits.sort((a, b) => Date.parse(a.meta.startedAt) - Date.parse(b.meta.startedAt));
    },

    async testsOnSha(query: ShaQuery): Promise<string[]> {
      const sha = query.sha.toLowerCase();
      const ids = new Set<string>();
      for (const o of repos.get(query.repo)?.observations ?? []) if (o.meta.sha === sha) ids.add(o.result.id);
      return [...ids].sort();
    },
  };
}
