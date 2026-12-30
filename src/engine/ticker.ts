// A repeating timer that keeps time in a hidden page. Browsers slow a hidden, silent page's own
// timers (Chrome: to once a minute after five minutes), so with the music muted the deck queued its
// next segment too late and a hold ran out. A worker's timers are not slowed that way, so the beat
// comes from one, built from a string so the host app has no file to serve. Where a worker can't be
// made (a strict content policy), it falls back to the page's own timer.

/** Call `fn` about every `ms` milliseconds until the returned function is called. */
export function every(ms: number, fn: () => void): () => void {
  let page: ReturnType<typeof setInterval> | null = null, worker: Worker | null = null, stopped = false;
  const fallback = () => { worker?.terminate(); worker = null; if (!stopped) page ??= setInterval(fn, ms); };
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms})`], { type: 'text/javascript' }));
    worker = new Worker(url);
    worker.onmessage = () => { if (!stopped) fn(); };
    worker.onerror = fallback;
    // Freed on the first tick: revoking at once can stop the worker loading.
    worker.addEventListener('message', () => URL.revokeObjectURL(url), { once: true });
  } catch { fallback(); }
  return () => { stopped = true; worker?.terminate(); if (page !== null) clearInterval(page); };
}
