import fs from 'node:fs';
import path from 'node:path';

// Chunk names are content hashes, so browsers may keep them forever.
const HEADERS = '/_next/static/*\n  Cache-Control: public, max-age=31536000, immutable\n';

async function countFiles(dir) {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of await fs.promises.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        files++;
        bytes += (await fs.promises.stat(full)).size;
      }
    }
  }
  return { files, bytes };
}

/**
 * Merge .next/static (as /_next/static) and public/ into the Worker assets folder.
 * Nothing is deleted: pages cached by browsers or the CDN may still reference the
 * hashed chunks of a previous build. Note public/ files win over the Worker.
 */
export async function copyAssets({ nextStatic, publicDir, outDir }) {
  await fs.promises.mkdir(outDir, { recursive: true });
  await fs.promises.cp(nextStatic, path.join(outDir, '_next', 'static'), { recursive: true, force: true });
  if (fs.existsSync(publicDir)) await fs.promises.cp(publicDir, outDir, { recursive: true, force: true });
  const total = await countFiles(outDir);
  await fs.promises.writeFile(path.join(outDir, '_headers'), HEADERS);
  return total;
}
