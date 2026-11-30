// Publisher state: a trimmed `.next` (build.tgz) and the published manifest (manifest.jsonl.gz).
// Both live under `state/` in the R2 bucket, which the Worker never serves.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

export const STATE_KEYS = { build: 'state/build.tgz', manifest: 'state/manifest.jsonl.gz' };
export const META_FILE = 'publish-meta.json';
const TRANSIENT = ['carried', 'unchanged'];

/**
 * Whether a path inside `.next` is left out of the archive. `rel` is relative to `.next`, with `/`.
 * Dropped: cache, diagnostics, turbopack, top-level trace files, and the prerendered output under
 * server/app/radio and server/app/sitemap* (html, rsc, meta, body files and *.segments directories):
 * keeping it would make `next start` serve stale country pages.
 */
export function shouldExclude(rel, isDir) {
  const parts = rel.split('/');
  const top = parts[0];
  if (top === 'cache' || top === 'diagnostics' || top === 'turbopack') return true;
  if (parts.length === 1 && top.startsWith('trace')) return true;
  if (top === 'server' && parts[1] === 'app' && parts.length > 2) {
    const first = parts[2];
    if (first === 'radio' || first.startsWith('radio.') || first.startsWith('sitemap')) {
      const name = parts[parts.length - 1];
      if (isDir) return name.endsWith('.segments');
      return /\.(html|rsc|meta|body)$/.test(name);
    }
  }
  return false;
}

function copyTrimmed(src, dest, rel = '') {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (shouldExclude(childRel, entry.isDirectory())) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTrimmed(from, to, childRel);
    else if (entry.isFile()) fs.copyFileSync(from, to);
    // symlinks and other special files are never part of a Next build; skipped on purpose
  }
}

function runTar(args, cwd) {
  const r = spawnSync('tar', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.error) throw new Error(`tar executable not available: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`tar failed (${args[0]}): ${(r.stderr || '').trim().slice(0, 500)}`);
  return r.stdout;
}

/** Build `outFile` (a .tgz) from a trimmed copy of `nextDir` plus a meta file. Returns the meta. */
export async function packBuild({ nextDir, outFile, nextVersion, apiBase }) {
  const idFile = path.join(nextDir, 'BUILD_ID');
  if (!fs.existsSync(idFile)) throw new Error(`${nextDir} has no BUILD_ID: run "next build" first`);
  const meta = { buildId: fs.readFileSync(idFile, 'utf8').trim(), nextVersion, apiBase, createdAt: new Date().toISOString() };

  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(path.resolve(outFile)), '.pack-'));
  try {
    copyTrimmed(nextDir, path.join(staging, '.next'));
    fs.writeFileSync(path.join(staging, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
    // Relative archive name with cwd set: a "C:\..." path would be read as host:path by GNU tar.
    runTar(['-czf', path.basename(outFile), '-C', staging, '.'], path.dirname(path.resolve(outFile)));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return meta;
}

function unsafeEntry(name) {
  if (name.includes('\\') || name.includes('\0')) return true;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((part) => part === '..');
}

/**
 * Extract into `dest` after checking every entry: no absolute paths, drive letters, backslashes,
 * `..` segments, symbolic links or hard links. Nothing is written when any entry is refused.
 */
export async function extractBuild({ archive, dest }) {
  const dir = path.dirname(path.resolve(archive));
  const file = path.basename(archive);
  const names = runTar(['-tzf', file], dir).split(/\r?\n/).filter(Boolean);
  for (const name of names) if (unsafeEntry(name)) throw new Error(`refusing unsafe archive entry: ${JSON.stringify(name)}`);
  const verbose = runTar(['-tvzf', file], dir).split(/\r?\n/).filter(Boolean);
  for (const line of verbose) if (/^[lh]/.test(line)) throw new Error(`refusing archive with a link entry: ${JSON.stringify(line.slice(0, 120))}`);

  fs.mkdirSync(dest, { recursive: true });
  runTar(['-xzf', file, '-C', path.resolve(dest)], dir);
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const p = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`refusing unsafe archive entry: link ${path.relative(dest, p)}`);
      if (entry.isDirectory()) walk(p);
    }
  };
  walk(dest);
}

export function readMeta(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), 'utf8'));
  for (const field of ['buildId', 'nextVersion', 'apiBase']) {
    if (typeof meta[field] !== 'string' || !meta[field]) throw new Error(`build meta is missing "${field}"`);
  }
  return meta;
}

/** Serialize a manifest (Map or array of entries) as sorted JSON Lines, gzip it, return the bytes. */
export function manifestGzBytes(entries) {
  const list = (entries instanceof Map ? [...entries.values()] : [...entries])
    .map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !TRANSIENT.includes(k))))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return zlib.gzipSync(`${list.map((e) => JSON.stringify(e)).join('\n')}\n`);
}

export function writeManifestGz(entries, file) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, manifestGzBytes(entries));
}

/** Parse manifest.jsonl.gz bytes into a Map. Any corruption is an error: never guess a manifest. */
export function readManifestGz(bytes) {
  let text;
  try {
    text = zlib.gunzipSync(bytes).toString('utf8');
  } catch (error) {
    throw new Error(`published manifest is not valid gzip: ${error.message}`);
  }
  const map = new Map();
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error(`published manifest is corrupt at line ${i + 1}`);
    }
    if (!entry || typeof entry.key !== 'string') throw new Error(`published manifest has an entry without key at line ${i + 1}`);
    map.set(entry.key, entry);
  });
  return map;
}
