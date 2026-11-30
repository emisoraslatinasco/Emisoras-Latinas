import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, UsageError } from '../lib/publish.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const WORKFLOW = path.join(REPO, '.github', 'workflows', 'publish-site.yml');
const text = fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
const lines = text.split('\n');

/** Text of the block that starts at a top-level `key:` line (until the next top-level key). */
function topLevel(key) {
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  assert.notEqual(start, -1, `missing top-level "${key}:"`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) && !lines[i].startsWith('#')) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

/** Steps of the (single) job, as { name, body } using the 6-space list item layout of this file. */
function steps() {
  const out = [];
  let current = null;
  let inSteps = false;
  for (const line of lines) {
    if (/^    steps:\s*$/.test(line)) {
      inSteps = true;
      continue;
    }
    if (!inSteps) continue;
    if (/^      - /.test(line)) {
      current = { name: (/name:\s*(.+)$/.exec(line) ?? [])[1]?.trim(), body: line };
      out.push(current);
    } else if (current) {
      current.body += `\n${line}`;
    }
  }
  return out;
}

/** Bodies of every `run:` entry (single line or block scalar). */
function runScripts() {
  const out = [];
  lines.forEach((line, i) => {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(line);
    if (!m) return;
    const indent = m[1].length;
    if (m[2] && !/^[|>][+-]?$/.test(m[2])) {
      out.push(m[2]);
      return;
    }
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() !== '' && lines[j].search(/\S/) <= indent) break;
      body.push(lines[j]);
    }
    out.push(body.join('\n'));
  });
  return out;
}

test('triggers: only the daily schedule and manual dispatch', () => {
  const on = topLevel('on');
  assert.match(on, /^\s{2}schedule:/m);
  assert.match(on, /cron:\s*'17 8 \* \* \*'/);
  assert.match(on, /^\s{2}workflow_dispatch:/m);
  const triggers = [...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]).sort();
  assert.deepEqual(triggers, ['schedule', 'workflow_dispatch']);
  assert.equal(/push:|pull_request|workflow_run|issue_comment|repository_dispatch|release:/.test(on), false);
});

test('dispatch inputs: countries (string) and dry_run (boolean, default true)', () => {
  const on = topLevel('on');
  assert.match(on, /countries:[\s\S]*?type:\s*string/);
  assert.match(on, /dry_run:[\s\S]*?type:\s*boolean[\s\S]*?default:\s*true/);
});

test('permissions are read-only and there is no write scope anywhere', () => {
  assert.match(topLevel('permissions'), /^\s{2}contents:\s*read\s*$/m);
  assert.equal(/:\s*write\b/.test(text), false);
  assert.equal(/^\s{4,}permissions:/m.test(text), false, 'no job-level permission widening');
});

test('concurrency queues runs instead of cancelling them; the job has a 60 minute timeout', () => {
  const concurrency = topLevel('concurrency');
  assert.match(concurrency, /group:\s*\S+/);
  assert.equal(/cancel-in-progress:\s*true/.test(concurrency), false);
  assert.match(text, /^\s{4}timeout-minutes:\s*60\s*$/m);
});

test('the job runs only on master, in the static-site environment', () => {
  assert.match(text, /^\s{4}if:\s*github\.ref == 'refs\/heads\/master'\s*$/m);
  assert.match(text, /^\s{4}environment:\s*static-site\s*$/m);
});

test('actions are pinned, credentials are not persisted, Node is 22', () => {
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(uses.map((u) => u.split('@')[0]).sort(), ['actions/checkout', 'actions/setup-node']);
  for (const u of uses) assert.match(u, /@(v\d+|[0-9a-f]{40})$/, `${u} must be pinned to a tag or a full SHA`);
  assert.match(text, /persist-credentials:\s*false/);
  assert.match(text, /node-version:\s*'?22'?\s*$/m);
});

test('inputs and other expressions never appear inside run scripts', () => {
  const scripts = runScripts();
  assert.ok(scripts.length >= 4, 'expected the check, install, publish and summary scripts');
  for (const script of scripts) assert.equal(script.includes('${{'), false, `inline expression in: ${script}`);
  assert.equal(/github\.event\.inputs|inputs\./.test(scripts.join('\n')), false);
  // the inputs travel through env instead
  assert.match(text, /FORCE_COUNTRIES:\s*\$\{\{\s*inputs\.countries\s*\}\}/);
  assert.match(text, /DRY_RUN:\s*\$\{\{\s*inputs\.dry_run\s*\}\}/);
});

test('R2 credentials are exposed only to the check and publish steps', () => {
  const all = steps();
  const header = text.slice(0, text.indexOf(all[0].body));
  assert.equal(/secrets\.R2_/.test(header), false, 'no secret at workflow or job level');
  const withSecrets = all.filter((s) => /secrets\.R2_/.test(s.body));
  assert.deepEqual(withSecrets.map((s) => s.name), ['Detect changes', 'Publish']);
  for (const s of withSecrets) {
    assert.match(s.body, /R2_ACCESS_KEY_ID:\s*\$\{\{\s*secrets\.R2_ACCESS_KEY_ID\s*\}\}/);
    assert.match(s.body, /R2_SECRET_ACCESS_KEY:\s*\$\{\{\s*secrets\.R2_SECRET_ACCESS_KEY\s*\}\}/);
  }
  assert.match(text, /R2_ACCOUNT_ID:\s*\$\{\{\s*vars\.R2_ACCOUNT_ID\s*\}\}/);
  const install = all.find((s) => /npm ci/.test(s.body));
  assert.equal(/secrets\./.test(install.body), false);
});

test('dependencies are installed without scripts and only when something changed', () => {
  const all = steps();
  const install = all.find((s) => /npm ci/.test(s.body));
  assert.match(install.body, /npm ci --ignore-scripts/);
  assert.match(install.body, /if:\s*steps\.check\.outputs\.changed == 'true'/);
  assert.equal((text.match(/npm ci/g) ?? []).length, 1);
  const publish = all.find((s) => s.name === 'Publish');
  assert.match(publish.body, /if:\s*steps\.check\.outputs\.changed == 'true'/);
  const order = all.map((s) => s.name);
  assert.ok(order.indexOf('Detect changes') < order.indexOf(install.name) && order.indexOf(install.name) < order.indexOf('Publish'));
});

test('a scheduled run is a real run; only an explicit dry_run=true dispatch is a dry run', () => {
  const publish = steps().find((s) => s.name === 'Publish');
  assert.match(publish.body, /"\$DRY_RUN" = "true"/);
  assert.match(publish.body, /publish\.mjs run --dry-run/);
  assert.match(publish.body, /publish\.mjs run\s*$/m);
});

test('the job summary step prints counts through the summary subcommand', () => {
  const summary = steps().find((s) => /GITHUB_STEP_SUMMARY/.test(s.body));
  assert.match(summary.body, /publish\.mjs summary/);
  assert.match(summary.body, /if:\s*always\(\)/);
  assert.equal(/secrets\./.test(summary.body), false);
});

test('the command line the workflow uses accepts an empty --force-countries', () => {
  const env = { R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'a', R2_SECRET_ACCESS_KEY: 'b' };
  assert.deepEqual(loadConfig({ argv: ['check', '--force-countries='], env }).forceCountries, []);
  assert.deepEqual(loadConfig({ argv: ['check', '--force-countries=gt,co'], env }).forceCountries, ['gt', 'co']);
  assert.equal(loadConfig({ argv: ['run', '--dry-run'], env }).dryRun, true);
  assert.equal(loadConfig({ argv: ['run'], env }).dryRun, false);
  assert.throws(() => loadConfig({ argv: ['check', '--dry-run'], env }), UsageError);
  assert.throws(() => loadConfig({ argv: ['run', '--force-countries=gt'], env }), UsageError);
  assert.throws(() => loadConfig({ argv: ['check', '--force-countries=gtm'], env }), UsageError);
  assert.throws(() => loadConfig({ argv: ['check'], env: { ...env, MAX_UPLOADS: 'many' } }), UsageError);
  assert.throws(() => loadConfig({ argv: ['check'], env: {} }), /R2_ACCESS_KEY_ID/);
});

test('package.json exposes the publisher scripts', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['static:publish'], 'node ops/static-site/publish.mjs');
  assert.equal(scripts['static:pack-state'], 'node ops/static-site/pack-state.mjs');
});
