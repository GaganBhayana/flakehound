import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VERSION as FORGE_CORE_VERSION } from 'forge-core';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  dependencies?: Record<string, string>;
};
const TAG_SPEC = /^git\+https:\/\/github\.com\/GaganBhayana\/forge-core\.git#(v\d+\.\d+\.\d+)$/;

/** The forge-core tag `package.json` pins, such as `v0.3.0`. */
function pinnedTag(): string {
  const spec = pkg.dependencies?.['forge-core'] ?? '';
  const match = TAG_SPEC.exec(spec);
  assert.ok(match?.[1], `forge-core must be pinned to a release tag, got "${spec}"`);
  return match[1];
}

describe('forge-core dependency', () => {
  it('is the only runtime dependency, pinned to a release tag over HTTPS', () => {
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['forge-core']);
    pinnedTag();
  });

  it('resolves to the built package at the pinned version', () => {
    assert.equal(`v${FORGE_CORE_VERSION}`, pinnedTag(), 'run npm install, or rerun the offline setup in CLAUDE.md');
    assert.match(import.meta.resolve('forge-core'), /\/node_modules\/forge-core\/dist\/index\.js$/);
  });

  it('matches the tag the offline setup in CLAUDE.md builds', () => {
    const claude = readFileSync(new URL('CLAUDE.md', root), 'utf8');
    const tags = [...claude.matchAll(/^FORGE_CORE_TAG=(\S+)$/gm)].map((m) => m[1]);
    assert.deepEqual(tags, [pinnedTag()]);
    const clones = [...claude.matchAll(/clone .*--branch (\S+) https:\/\/github\.com\/GaganBhayana\/forge-core\b/g)].map((m) => m[1]);
    assert.deepEqual(clones, ['"$FORGE_CORE_TAG"']);
  });
});
