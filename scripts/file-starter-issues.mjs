#!/usr/bin/env node
// File each "## title" section of .github/GOOD-FIRST-ISSUES.md as a GitHub issue (skips titles that already exist).
// Usage: node scripts/file-starter-issues.mjs [owner/repo] [--dry-run]. Run scripts/sync-labels.mjs first.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const repo = args.find((a) => !a.startsWith('--')) ?? 'cagataycali/tin';
const md = readFileSync(new URL('../.github/GOOD-FIRST-ISSUES.md', import.meta.url), 'utf8');
const issues = md.split(/^## /m).slice(1).map((s) => {
  const [title, labelLine, ...rest] = s.split('\n');
  const m = labelLine.match(/^labels: (.+)$/);
  if (!m) throw new Error(`"${title}": second line must be "labels: …"`);
  return { title: title.trim(), labels: m[1].split(',').map((l) => l.trim()), body: rest.join('\n').trim() };
});
const existing = dry ? [] : JSON.parse(execFileSync('gh', ['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '500', '--json', 'title'], { encoding: 'utf8' })).map((i) => i.title);
for (const i of issues) {
  if (existing.includes(i.title)) { console.log(`skip (exists): ${i.title}`); continue; }
  const cmd = ['issue', 'create', '--repo', repo, '--title', i.title, '--body', i.body, ...i.labels.flatMap((l) => ['--label', l])];
  if (dry) console.log(`would file: ${i.title}  [${i.labels.join(', ')}]  (${i.body.length} chars)`);
  else execFileSync('gh', cmd, { stdio: 'inherit' });
}
