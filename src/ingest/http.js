/**
 * HTTP for ingest sources. Errors carry the status and a slice of the body, so the runner can tell
 * an expired login (401/403 naming a token or session) from a rate limit (429) from anything else
 * (src/ingest/runner.js classifyError).
 *
 * 429/503 and 5xx and network errors are retried with a growing pause; any other non-2xx is thrown
 * at once (a 401/403 is never retried here: a dead session must not be hammered). A source that
 * knows a 401 means "fetch a fresh public token" (NAV) handles that itself.
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status, url, body = '') {
    super(`HTTP ${status} from ${String(url).slice(0, 120)}${body ? `: ${String(body).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`);
    this.status = status;
    this.url = url;
    this.body = String(body || '').slice(0, 500);
  }
}

/**
 * fetch with retries. Returns the parsed body (as 'json' | 'text'), or null for a status listed in
 * `nullOn` (e.g. 404 past the last page).
 */
async function request(url, init = {}, {
  as = 'json', timeoutMs = 90000, attempts = 4, nullOn = [], fetch: fetchImpl = globalThis.fetch,
  sleep = realSleep, backoffMs = 5000,
} = {}) {
  let last;
  for (let i = 1; i <= attempts; i++) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, headers: { 'user-agent': UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      last = e;
      if (i < attempts) await sleep(backoffMs * i);
      continue;
    }
    if (res.ok) return as === 'text' ? res.text() : res.json();
    if (nullOn.includes(res.status)) return null;
    const body = await res.text().catch(() => '');
    last = new HttpError(res.status, url, body);
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
      if (i < attempts) await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 300000) : backoffMs * 2 ** (i - 1));
      continue;
    }
    throw last;
  }
  throw last;
}

module.exports = { request, HttpError, UA };
