import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

const CARRY = 512;
const LINK = /href="(\/radio\/[a-z]{2}\/(?:genero|region)\/[^"#?\s]+)"/g;
const LOCALHOST =
  /(?:\/\/|\\?\/\\?\/)(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?|(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}/i;
const ITEMS = /"numberOfItems":(\d+)/;

/**
 * Single-pass inspector for a response body: sha256, size, links to genre/region
 * pages, localhost leaks, JSON-LD item count and sitemap <loc> count. Keeps only a
 * small text window between chunks, so memory does not depend on page size.
 */
export class PageScanner {
  constructor() {
    this.hash = createHash('sha256');
    this.size = 0;
    this.decoder = new StringDecoder('utf8');
    this.carry = '';
    this.locTail = '';
    this.links = new Set();
    this.localhost = false;
    this.numberOfItems = undefined;
    this.locCount = 0;
  }

  get carryLength() {
    return this.carry.length;
  }

  write(buffer) {
    this.hash.update(buffer);
    this.size += buffer.length;
    this.#scan(this.decoder.write(buffer));
  }

  #scan(chunk) {
    if (!chunk) return;
    const text = this.carry + chunk;

    for (const match of text.matchAll(LINK)) this.links.add(match[1]);
    if (!this.localhost && LOCALHOST.test(text)) this.localhost = true;
    if (this.numberOfItems === undefined) {
      const m = ITEMS.exec(text);
      if (m) this.numberOfItems = Number(m[1]);
    }

    // '<loc>' is 5 chars, so a 4-char tail can never contain a whole token twice.
    const locText = this.locTail + chunk;
    let at = locText.indexOf('<loc>');
    while (at !== -1) {
      this.locCount++;
      at = locText.indexOf('<loc>', at + 5);
    }
    this.locTail = locText.slice(-4);

    this.carry = text.slice(-CARRY);
  }

  finish() {
    this.#scan(this.decoder.end());
    return {
      sha256: this.hash.digest('hex'),
      size: this.size,
      links: this.links,
      localhost: this.localhost,
      numberOfItems: this.numberOfItems,
      locCount: this.locCount,
    };
  }
}
