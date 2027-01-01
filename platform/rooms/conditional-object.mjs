export const maxObjectBytes = 2 * 1024 * 1024;
export const objectTokenValid = token => typeof token === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(token);
export const strongObjectVersion = version => typeof version === 'string' && /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(version);

function objectEndpoint(url) {
  if (typeof url === 'string') {
    const local = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/cut$/.exec(url);
    if (local && Number(local[1]) <= 65535) return url;
    // TLS is only the transport check. The caller must separately review the
    // endpoint's ownership, access controls and non-reusing linearizable CAS.
    if (/^https:\/\/[^\s@/?#\\]+(?:\/[^\s?#\\]*)?$/.test(url) && URL.canParse(url)) return new URL(url).href;
  }
  throw new TypeError('Invalid conditional object endpoint');
}

function unavailable(response) {
  void response?.body?.cancel().catch(() => {});
  throw new Error('Conditional object unavailable');
}

function versionOf(response) {
  const version = response.headers.get('ETag');
  if (!strongObjectVersion(version)) unavailable(response);
  return version;
}

async function readValue(response) {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let bytes = 0, value = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return value + decoder.decode();
      bytes += part.value.byteLength;
      if (bytes > maxObjectBytes) unavailable();
      value += decoder.decode(part.value, { stream: true });
    }
  } catch {
    void reader.cancel().catch(() => {});
    unavailable();
  } finally {
    reader.releaseLock();
  }
}

// Versions are opaque strong ETags, including their quotes. A missing object
// and a mismatched PUT are distinct from transport errors (including lost ACKs).
export function conditionalObject({ url, token, fetch = globalThis.fetch }) {
  const endpoint = objectEndpoint(url);
  if (!objectTokenValid(token) || typeof fetch !== 'function') throw new TypeError('Invalid conditional object configuration');
  const headers = { Authorization: `Bearer ${token}`, 'Cache-Control': 'no-cache, no-store' };
  const encoder = new TextEncoder();

  async function request(method, options) {
    try {
      return await fetch(endpoint, { method, headers, cache: 'no-store', credentials: 'omit', redirect: 'error', ...options });
    } catch {
      unavailable();
    }
  }

  return {
    async read() {
      const response = await request('GET');
      if (response.status === 404) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      if (response.status !== 200) unavailable(response);
      const version = versionOf(response);
      return { version, value: await readValue(response) };
    },
    async readVersion() {
      const response = await request('HEAD');
      if (response.status === 404) return null;
      if (response.status !== 200) unavailable(response);
      return versionOf(response);
    },
    async compareAndSwap(expected, value) {
      if (expected !== null && !strongObjectVersion(expected)) throw new TypeError('Invalid conditional object version');
      if (typeof value !== 'string' || !value.isWellFormed()) throw new TypeError('Invalid conditional object value');
      if (value.length > maxObjectBytes) throw new RangeError('Conditional object exceeds 2 MiB');
      const body = encoder.encode(value);
      if (body.byteLength > maxObjectBytes) throw new RangeError('Conditional object exceeds 2 MiB');
      const condition = expected === null ? { 'If-None-Match': '*' } : { 'If-Match': expected };
      const response = await request('PUT', { body, headers: { ...headers, ...condition, 'Content-Type': 'text/plain; charset=utf-8' } });
      if (response.status === 412) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      if (response.status !== 200 && response.status !== 201 && response.status !== 204) unavailable(response);
      const version = versionOf(response);
      if (version === expected) unavailable(response);
      void response.body?.cancel().catch(() => {});
      return version;
    },
  };
}