/**
 * Bounded-concurrency runner over a sync or async iterable. Items are pulled only
 * when a slot is free, so a lazy producer (API pagination) never buffers more than
 * `concurrency` items. A failing worker is reported through `onError` and does not
 * stop the others.
 */
export function createPool({ concurrency = 4 } = {}) {
  return {
    async run(iterable, worker, onError = () => {}) {
      const iterator = iterable[Symbol.asyncIterator]?.() ?? iterable[Symbol.iterator]();
      const running = new Set();
      let exhausted = false;
      for (;;) {
        while (!exhausted && running.size < concurrency) {
          const next = await iterator.next();
          if (next.done) {
            exhausted = true;
            break;
          }
          const item = next.value;
          const task = Promise.resolve()
            .then(() => worker(item))
            .catch((error) => onError(error, item))
            .finally(() => running.delete(task));
          running.add(task);
        }
        if (running.size === 0) return;
        await Promise.race(running);
      }
    },
  };
}
