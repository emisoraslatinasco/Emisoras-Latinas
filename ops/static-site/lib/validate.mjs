/**
 * Detects pages that render with HTTP 200 but with empty data because an API call
 * failed (loadStationsByCountry swallows errors and returns []). The expected totals
 * come from the same API, queried by the crawler.
 */
export function checkPage({ kind, scan, expected }) {
  const total = expected?.total;
  if (kind === 'country' && total !== undefined) {
    const n = scan.numberOfItems;
    if (n === undefined) return { ok: false, reason: 'country page without numberOfItems (stations missing)' };
    if (total > 0 && n === 0) return { ok: false, reason: 'country page rendered with 0 stations' };
    if (Math.abs(n - total) > Math.max(2, total * 0.02)) return { ok: false, reason: `country page lists ${n} stations, API has ${total}` };
  }
  if (kind === 'sitemap' && total !== undefined) {
    if (scan.locCount < Math.floor(total * 0.9)) return { ok: false, reason: `sitemap has ${scan.locCount} urls for ${total} stations` };
  }
  return { ok: true };
}

/** Thresholds that decide whether the upload list may be emitted. */
export function evaluateRun({ attempted, failed, fatal, full, stationsOk = 0, apiTotal = 0 }) {
  const reasons = [];
  if (fatal) reasons.push('fatal error (localhost leak or missing not-found page)');
  if (attempted === 0) reasons.push('no pages were attempted');
  else if (failed / attempted > 0.01) reasons.push(`${failed} of ${attempted} pages failed (more than 1%)`);
  if (full && stationsOk < apiTotal * 0.9) reasons.push(`only ${stationsOk} station pages for ${apiTotal} in the API (below 90%)`);
  return { ok: reasons.length === 0, reasons };
}
