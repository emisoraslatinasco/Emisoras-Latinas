import fs from 'node:fs';
import path from 'node:path';

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * `wrangler r2 bulk put` takes one --content-type per invocation, so entries are
 * grouped by content type and chunked. Items use the format wrangler validates:
 * [{ "key": "...", "file": "<path relative to the cwd>" }].
 */
export function buildUploadLists(entries, { fileRoot, chunkSize = 10000 }) {
  const groups = new Map();
  for (const e of entries) {
    if (e.unchanged) continue;
    if (!groups.has(e.contentType)) groups.set(e.contentType, []);
    groups.get(e.contentType).push({ key: e.key, file: `${fileRoot}/${e.file}`.replace(/\\/g, '/') });
  }
  const lists = [];
  let typeIndex = 0;
  for (const [contentType, items] of groups) {
    typeIndex++;
    for (let i = 0, part = 1; i < items.length; i += chunkSize, part++) {
      lists.push({ name: `list-${typeIndex}-${slug(contentType)}-${part}.json`, contentType, items: items.slice(i, i + chunkSize) });
    }
  }
  return lists;
}

export function writeUploadLists(lists, { dir, relDir, bucket }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const old of fs.readdirSync(dir)) fs.rmSync(path.join(dir, old), { force: true });
  const plan = [];
  const commands = [];
  for (const list of lists) {
    fs.writeFileSync(path.join(dir, list.name), JSON.stringify(list.items));
    const filename = `${relDir}/${list.name}`;
    plan.push({ list: filename, contentType: list.contentType, count: list.items.length });
    commands.push(`npx wrangler r2 bulk put ${bucket} --filename ${filename} --content-type "${list.contentType}" --remote`);
  }
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(plan, null, 2));
  fs.writeFileSync(path.join(dir, 'commands.txt'), `${commands.join('\n')}\n`);
  return plan;
}
