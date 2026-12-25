import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { APPEND_SQL, HISTORY_SQL, SHA_SQL, USED_COLUMNS, createPostgresStore, type Query } from './postgres.ts';
import { meta, result } from './contract.ts';

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

/** Column names declared in a `CREATE TABLE` block of schema.sql. */
function schemaColumns(table: string): string[] {
  const block = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(SCHEMA)?.[1];
  assert.ok(block, `schema.sql has no table ${table}`);
  return block
    .split('\n')
    .map((line) => /^\s+([a-z_]+)\s+(?:bigint|integer|text|timestamptz)\b/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

test('schema.sql declares every column the Postgres adapter uses', () => {
  for (const [table, columns] of Object.entries(USED_COLUMNS)) {
    const declared = schemaColumns(table);
    for (const column of columns) assert.ok(declared.includes(column), `${table}.${column} missing from schema.sql`);
  }
});

test('every column named in the adapter SQL is a used column', () => {
  const known = new Set<string>(Object.values(USED_COLUMNS).flat());
  for (const sql of [APPEND_SQL, HISTORY_SQL, SHA_SQL]) {
    for (const [, column] of sql.matchAll(/\b(?:u|r|t|up)\.([a-z_]+)\b/g)) assert.ok(known.has(column ?? ""), `unknown column ${column}`);
  }
});

test('values go only into parameters, never into the SQL text', async () => {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const query: Query = async (sql, params) => {
    calls.push({ sql, params });
    return { rows: sql === APPEND_SQL ? [{ stored: 1, results: 1 }] : [] };
  };
  const store = createPostgresStore(query);
  const hostile = "x'); DROP TABLE uploads; --";
  assert.deepEqual(await store.append(meta({ job: hostile }), [result(hostile, { message: hostile })]), { stored: true, results: 1 });
  await store.history({ repo: 'octo/app', window: { from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' }, testIds: [hostile] });
  await store.testsOnSha({ repo: 'octo/app', sha: 'A'.repeat(40) });
  assert.deepEqual(calls.map((c) => c.sql), [APPEND_SQL, HISTORY_SQL, SHA_SQL]);
  assert.ok(calls.every((c) => !c.sql.includes('DROP')));
  assert.equal(calls[2]!.params[1], 'a'.repeat(40));
  assert.deepEqual(JSON.parse(calls[0]!.params[9] as string)[0].message, hostile);
});

test('a repeated upload reported by the database maps to stored: false', async () => {
  const store = createPostgresStore(async () => ({ rows: [{ stored: 0, results: 0 }] }));
  assert.deepEqual(await store.append(meta(), [result('a')]), { stored: false, results: 0 });
});

test('duration_ms is a bigint, so a JUnit time past 24.8 days still stores', () => {
  // parseDuration returns any safe integer of milliseconds; an integer column overflows
  // at 2^31 - 1 (time="2147484" seconds) and the whole upload would be refused.
  assert.match(SCHEMA, /^\s+duration_ms\s+bigint\b/m);
  assert.match(APPEND_SQL, /'duration_ms'\)::bigint AS duration_ms/);
});
