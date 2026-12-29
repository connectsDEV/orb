import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { openJsonLines } from './json-lines.mjs';

export function memoryWebSocket(accept) {
  class Socket extends EventTarget {
    readyState = 0;
    send(text) {
      assert.equal(this.readyState, 1);
      queueMicrotask(() => { if (this.peer.readyState === 1) this.peer.dispatchEvent(new MessageEvent('message', { data: text })); });
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = this.peer.readyState = 3;
      queueMicrotask(() => {
        this.dispatchEvent(new Event('close'));
        this.peer.dispatchEvent(new Event('close'));
      });
    }
  }
  return class extends Socket {
    constructor(url) {
      super();
      assert.equal(new URL(url).protocol, 'wss:');
      this.peer = new Socket();
      this.peer.peer = this;
      queueMicrotask(() => {
        if (this.readyState === 3) return;
        this.readyState = this.peer.readyState = 1;
        accept(this.peer);
        if (this.readyState === 1) this.dispatchEvent(new Event('open'));
      });
    }
  };
}

export function localEngine(exchange, options = {}) {
  const input = new PassThrough(), output = new PassThrough();
  output.on('data', async data => {
    try {
      const reply = await exchange(JSON.parse(data.toString()));
      if (reply !== undefined && !input.destroyed) input.write(`${JSON.stringify(reply)}\n`);
    } catch (error) { input.destroy(error); }
  });
  return openJsonLines({ input, output, ...options });
}
