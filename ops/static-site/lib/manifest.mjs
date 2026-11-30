import fs from 'node:fs';
import readline from 'node:readline';
import { once } from 'node:events';

/** Append-only JSON Lines manifest; doubles as the resume log. */
export class Manifest {
  constructor(file) {
    this.file = file;
  }

  async open() {
    this.stream = fs.createWriteStream(this.file, { flags: 'a' });
    await once(this.stream, 'open');
  }

  async append(entry) {
    if (!this.stream.write(`${JSON.stringify(entry)}\n`)) await once(this.stream, 'drain');
  }

  async close() {
    await new Promise((resolve) => this.stream.end(resolve));
  }

  /** key -> latest entry. A truncated or corrupt line (killed run) is ignored. */
  static async load(file) {
    const entries = new Map();
    if (!fs.existsSync(file)) return entries;
    const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry.key === 'string') entries.set(entry.key, entry);
      } catch {
        // partial write from an interrupted run
      }
    }
    return entries;
  }
}

/** Resume only an unfinished run of the same build; anything else starts clean. */
export function decideMode({ state, buildId, fresh = false }) {
  if (fresh || !state || state.complete || state.buildId !== buildId) return 'new';
  return 'resume';
}
