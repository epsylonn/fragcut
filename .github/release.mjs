#!/usr/bin/env node
// CI helper for .github/workflows/release.yml
//
//   node .github/release.mjs check <tag>
//       every version string in the repo must match the tag (v1.2.3)
//   node .github/release.mjs notes <tag> <out.md>
//       writes the release notes for dist/fragcut-<version>-win64.zip:
//       the CHANGELOG section, the workflow run link, size and SHA-256

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, tag, outArg] = process.argv.slice(2);
const ver = String(tag || '').replace(/^v/, '');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const fail = (msg) => { console.error('release: ' + msg); process.exit(1); };

if (!/^\d+\.\d+\.\d+$/.test(ver)) fail('tag must look like v1.2.3, got: ' + tag);

if (cmd === 'check') {
  const checks = [
    ['build-dist.mjs', /const VERSION = '([^']+)'/],
    ['core/main.go', /version\s*=\s*"([^"]+)"/],
    ['ui/src-tauri/Cargo.toml', /^version\s*=\s*"([^"]+)"/m],
    ['ui/src-tauri/tauri.conf.json', /"version"\s*:\s*"([^"]+)"/],
  ];
  let bad = 0;
  for (const [file, re] of checks) {
    const m = read(file).match(re);
    const got = m ? m[1] : '(not found)';
    console.log(`${got === ver ? 'ok  ' : 'FAIL'} ${file}: ${got}`);
    if (got !== ver) bad++;
  }
  if (bad) fail(`tag ${tag} does not match ${bad} version string(s)`);
} else if (cmd === 'notes') {
  if (!outArg) fail('usage: release.mjs notes <tag> <out.md>');
  const zipName = `fragcut-${ver}-win64.zip`;
  const zip = path.join(ROOT, 'dist', zipName);
  if (!fs.existsSync(zip)) fail('zip not found: ' + zip);
  const buf = fs.readFileSync(zip);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const lines = read('CHANGELOG.md').split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp('^##\\s+\\[?' + ver.replace(/\./g, '\\.') + '\\]?(\\s|$)').test(l));
  let section = '';
  if (start >= 0) {
    let end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
    if (end < 0) end = lines.length;
    section = lines.slice(start + 1, end).join('\n').trim();
  }
  const server = process.env.GITHUB_SERVER_URL || 'https://github.com';
  const repo = process.env.GITHUB_REPOSITORY || 'epsylonn/fragcut';
  const run = process.env.GITHUB_RUN_ID ? ` ([run](${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}))` : '';
  const commit = process.env.GITHUB_SHA || 'the tagged commit';
  const notes = [
    section || `FragCut ${ver}`,
    '',
    '---',
    `Built and uploaded by GitHub Actions from commit ${commit}${run}.`,
    '',
    `${zipName} - ${buf.length} bytes`,
    '',
    `SHA-256: \`${sha}\``,
    '',
  ].join('\n');
  fs.writeFileSync(path.resolve(ROOT, outArg), notes, 'utf8');
  console.log(notes);
} else {
  fail('usage: release.mjs check <tag> | notes <tag> <out.md>');
}
