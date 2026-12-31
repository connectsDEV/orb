import { beaconInlineCsp } from './beacon/export-assets.mjs';

export const BROWSER_PLAYER_PATH = '/browser/room';
export const DESKTOP_PLAYER_PATH = '/desktop/room';

const upgradeHeaders = new Set(['host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version']);
export const isUpgradeHeader = name => upgradeHeaders.has(name);
const browserHeaders = new Set([...upgradeHeaders, 'origin', 'pragma', 'cache-control', 'user-agent',
  'accept', 'accept-encoding', 'accept-language', 'sec-websocket-extensions',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform']);
const assetTypes = new Set(['text/html; charset=utf-8', 'text/javascript; charset=utf-8', 'text/css; charset=utf-8',
  'application/wasm', 'application/octet-stream', 'image/png']);
const blockedAssetHeaders = new Set(['authorization', 'proxy-authorization', 'cookie', 'cookie2',
  'content-length', 'transfer-encoding', 'expect', 'upgrade']);
const LOOPBACK_HOST = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const INVALID_HEADER_VALUE = /[^\x20-\x7e]/;
const ASSET_PATH = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*)?$/;
const SOCKET_KEY = /^[A-Za-z0-9+/]{21}[AQgw]==$/;
const browserMetadata = [
  ['sec-fetch-mode', 'websocket'], ['sec-fetch-dest', 'empty'],
  ['pragma', 'no-cache'], ['cache-control', 'no-cache'],
];

function loopbackHost(host) {
  const match = LOOPBACK_HOST.exec(host);
  return match !== null && Number(match[1]) <= 65535;
}

function readHeaders(request, allowed) {
  const raw = request.rawHeaders;
  if (!Array.isArray(raw) || raw.length % 2 || raw.length > 64) return;
  const headers = new Map();
  let bytes = 0;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i], value = raw[i + 1];
    if (typeof name !== 'string' || typeof value !== 'string' || name.length > 64 || value.length > 1024) return;
    bytes += name.length + value.length + 4;
    if (bytes > 4096 || !HEADER_NAME.test(name) || INVALID_HEADER_VALUE.test(value)) return;
    const lower = name.toLowerCase();
    if (headers.has(lower) || !allowed(lower)) return;
    headers.set(lower, value);
  }
  return headers;
}

export function pairedUpgrade(request, host, { desktop }) {
  if (!loopbackHost(host) || request.method !== 'GET' || request.httpVersion !== '1.1') return false;
  const browser = request.url === BROWSER_PLAYER_PATH;
  if (!browser && !(desktop === true && request.url === DESKTOP_PLAYER_PATH)) return false;
  const names = browser ? browserHeaders : upgradeHeaders;
  const headers = readHeaders(request, name => names.has(name));
  if (!headers || headers.get('host') !== host || headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
    headers.get('connection')?.toLowerCase() !== 'upgrade' || headers.get('sec-websocket-version') !== '13' ||
    !SOCKET_KEY.test(headers.get('sec-websocket-key'))) return false;
  // Godot 4.8 WebSocketPeer's native WSLPeer sends only these five required headers by default.
  // The separately enabled desktop path classifies that profile; it does not authenticate the client.
  if (!browser) return true;

  if (headers.get('origin') !== `https://${host}`) return false;
  // Offer from Chromium's WebSocketHandshakeStreamCreateHelper. Compression stays disabled on the server.
  if (headers.has('sec-websocket-extensions') &&
    headers.get('sec-websocket-extensions') !== 'permessage-deflate; client_max_window_bits') return false;
  for (const [name, value] of browserMetadata) {
    if (headers.has(name) && headers.get(name) !== value) return false;
  }
  return true;
}

/** Snapshot only the caller-reviewed bytes. There is no path resolution, filesystem or fallback asset. */
export function pairedPlayerAssets(assets) {
  if (assets === null || typeof assets !== 'object' || Array.isArray(assets)) throw new TypeError('Invalid paired player assets');
  const inline = beaconInlineCsp(assets);
  const snapshot = new Map();
  for (const [path, asset] of Object.entries(assets)) {
    const contentType = asset?.contentType;
    if (path.length > 128 || !ASSET_PATH.test(path) ||
      ['/game', '/room', BROWSER_PLAYER_PATH, DESKTOP_PLAYER_PATH].includes(path) || !assetTypes.has(contentType)) {
      throw new TypeError('Invalid paired player asset');
    }
    const bytes = asset.body;
    if (!(typeof bytes === 'string' || Buffer.isBuffer(bytes))) throw new TypeError('Invalid paired player asset');
    // Verified assets already return a fresh copy on access; generic Buffer inputs do not.
    const body = inline || typeof bytes === 'string' ? bytes : Buffer.from(bytes);
    snapshot.set(path, { contentType, body, length: Buffer.byteLength(body) });
  }
  return (request, response, host) => {
    if (request.method !== 'GET' || request.httpVersion !== '1.1' || !loopbackHost(host)) return false;
    const asset = snapshot.get(request.url);
    if (!asset) return false;
    const headers = readHeaders(request, name => !blockedAssetHeaders.has(name) && !name.startsWith('sec-websocket-'));
    if (!headers || headers.get('host') !== host || (headers.has('origin') && headers.get('origin') !== `https://${host}`)) return false;
    const allowInline = request.url === '/index.html' && inline;
    const scripts = allowInline ? ` ${inline.script}` : '';
    const styles = allowInline ? ` ${inline.style}` : '';
    response.writeHead(200, {
      Connection: 'close',
      'Content-Type': asset.contentType,
      'Content-Length': asset.length,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'${scripts}; style-src 'self'${styles}; img-src 'self'; worker-src 'self'; connect-src https://${host} wss://${host}${BROWSER_PLAYER_PATH}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    }).end(asset.body);
    return true;
  };
}
