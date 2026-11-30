const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `fn` and retry with exponential backoff.
 * A thrown error is always retried; a returned value is retried only when
 * `shouldRetry(value)` is true. When attempts run out the last value is returned
 * (or the last error is rethrown), so callers decide how to report it.
 */
export async function retry(fn, { retries = 4, baseMs = 500, factor = 2, maxMs = 8000, sleep = defaultSleep, shouldRetry = () => false } = {}) {
  let delay = baseMs;
  for (let attempt = 0; ; attempt++) {
    try {
      const value = await fn(attempt);
      if (!shouldRetry(value) || attempt >= retries) return value;
    } catch (error) {
      if (attempt >= retries) throw error;
    }
    await sleep(Math.min(delay, maxMs));
    delay *= factor;
  }
}
