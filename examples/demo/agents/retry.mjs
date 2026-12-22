// Retry helper for the demo agents: network errors, 5xx, 429 and 401 (the seed job may still be
// rewriting the token file) are retried; other answers are returned or thrown at once.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isRetryable(err) {
  const status = err?.status;
  if (typeof status === 'number') return status === 401 || status === 408 || status === 425 || status === 429 || status >= 500;
  // fetch network failures (ECONNREFUSED, DNS, reset) and timeouts have no status
  return err?.name === 'TypeError' || err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ECONNREFUSED';
}

/** Run fn(attempt) up to delaysMs.length + 1 times. */
export async function withRetry(fn, { delaysMs = [1000, 3000, 5000], shouldRetry = isRetryable, onRetry = () => {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const delay = delaysMs[attempt - 1];
      if (delay === undefined || !shouldRetry(err)) throw err;
      onRetry(err, attempt, delay);
      await sleep(delay);
    }
  }
}

export function describeError(err) {
  if (!err) return 'unknown error';
  const cause = err.cause?.code || err.cause?.message;
  return `${err.message || String(err)}${cause && !String(err.message).includes(cause) ? ` (${cause})` : ''}`;
}
