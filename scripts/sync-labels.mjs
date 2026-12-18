#!/usr/bin/env node
// Create/update GitHub labels from .github/labels.yml via the gh CLI.
// Usage: node scripts/sync-labels.mjs [owner/repo] [--dry-run]
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const repo = args.find((a) => !a.startsWith('--')) ?? 'cagataycali/tin';
const text = readFileSync(new URL('../.github/labels.yml', import.meta.url), 'utf8');
const labels = [];
for (const line of text.split('\n')) {
  const m = line.match(/^- \{name: (?:"([^"]+)"|([^,]+)), color: ([0-9a-f]{6}), description: "([^"]*)"\}$/);
  if (m) labels.push({ name: m[1] ?? m[2].trim(), color: m[3], description: m[4] });
}
if (!labels.length) throw new Error('no labels parsed from .github/labels.yml');
for (const l of labels) {
  const cmd = ['label', 'create', l.name, '--repo', repo, '--color', l.color, '--description', l.description, '--force'];
  if (dry) console.log('gh', cmd.map((c) => JSON.stringify(c)).join(' '));
  else { execFileSync('gh', cmd, { stdio: 'inherit' }); }
}
console.log(`${dry ? 'would sync' : 'synced'} ${labels.length} labels on ${repo}`);
