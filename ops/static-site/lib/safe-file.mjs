import { createHash } from 'node:crypto';

/**
 * Staging path (relative to dist/) for an R2 key. Keys can be long, mixed case or
 * contain names Windows reserves, so files are named after the key's hash and the
 * manifest maps key -> file. Fixed length (< 100 chars) and always lowercase hex.
 */
export function fileForKey(key) {
  const hash = createHash('sha256').update(key, 'utf8').digest('hex');
  return `pages/${hash.slice(0, 2)}/${hash}`;
}
