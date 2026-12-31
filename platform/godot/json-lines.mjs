import { MAX_BYTES, RoomError, decode, encode, int, requireThat } from './wire.mjs';

/** Exclusive, ordered JSON-lines pipe between trusted local processes. No retry. */
export function openJsonLines({ input, output, timeoutMs = 500 }) {
  requireThat(int(timeoutMs, 1) && timeoutMs <= 30_000);
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending, closed = false, length = 0;
  const chunks = [];
  const loss = new AbortController();
  function close() {
    if (closed) return;
    closed = true;
    loss.abort();
    pending?.finish(pending.reject, new RoomError('unavailable'));
    input.off('data', onData);
    input.destroy();
    output.destroy();
    chunks.length = 0;
  }
  function onData(bytes) {
    try {
      requireThat(Buffer.isBuffer(bytes) && pending);
      const newline = bytes.indexOf(10);
      const end = newline < 0 ? bytes.length : newline;
      length += end;
      requireThat(length <= MAX_BYTES && (newline < 0 || newline === bytes.length - 1));
      chunks.push(bytes.subarray(0, end));
      if (newline < 0) return;
      const line = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length);
      const reply = decode(utf8.decode(line));
      chunks.length = 0;
      length = 0;
      pending.finish(pending.resolve, reply);
    } catch { close(); }
  }
  input.on('data', onData).once('end', close).once('close', close).on('error', close);
  output.once('close', close).on('error', close);
  return Object.freeze({
    request(value, signal) {
      requireThat(!closed && !pending && !signal?.aborted, 'unavailable');
      const line = `${encode(value)}\n`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(close, timeoutMs);
        pending = { resolve, reject, finish(settle, result) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', close);
          pending = undefined;
          settle(result);
        } };
        signal?.addEventListener('abort', close, { once: true });
        try { output.write(line, error => { if (error) close(); }); } catch { close(); }
      });
    },
    close, lost: loss.signal,
  });
}
