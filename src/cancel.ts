// Lets the Stop button abort any edit review that is still open or queued.
const controllers = new Set<AbortController>();

export function trackedSignal(upstream?: AbortSignal): AbortSignal {
  const ctl = new AbortController();
  controllers.add(ctl);
  if (upstream) {
    if (upstream.aborted) {
      ctl.abort();
    } else {
      upstream.addEventListener('abort', () => ctl.abort());
    }
  }
  return ctl.signal;
}

export function cancelAllEdits(): void {
  for (const c of [...controllers]) {
    c.abort();
  }
  controllers.clear();
}