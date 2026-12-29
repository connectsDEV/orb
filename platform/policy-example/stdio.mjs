const LIMIT = 1_048_576;

export function createStdio(fromBridge, toBridge, timeoutMs) {
  let buffer = '';
  let pending;
  let closed = false;
  let nextId = 0;

  fromBridge.setEncoding('utf8');
  fromBridge.on('data', receive);
  fromBridge.once('end', close);
  fromBridge.once('close', close);
  fromBridge.on('error', close);
  toBridge.on('error', close);
  toBridge.once('close', close);

  function close() {
    if (closed) return;
    closed = true;
    buffer = '';
    fromBridge.off('data', receive);
    fromBridge.destroy();
    toBridge.end();
    finish(false, new Error('Player MCP stdio closed or returned an invalid response.'));
  }

  function finish(ok, value) {
    if (!pending) return;
    const request = pending;
    pending = undefined;
    clearTimeout(request.timer);
    if (ok) request.resolve(value);
    else request.reject(value);
  }

  function receive(chunk) {
    let start = 0;
    while (!closed && start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline === -1 ? chunk.length : newline;
      if (buffer.length + end - start > LIMIT) return close();
      buffer += chunk.slice(start, end);
      if (newline === -1) return;
      let message;
      try { message = JSON.parse(buffer); } catch { return close(); }
      buffer = '';
      start = newline + 1;
      if (!message || message.jsonrpc !== '2.0') return close();
      if (typeof message.method === 'string' && !Object.hasOwn(message, 'id')) continue;
      if (!pending || message.id !== pending.id || Object.hasOwn(message, 'method')) return close();
      const hasResult = Object.hasOwn(message, 'result');
      if (hasResult === Object.hasOwn(message, 'error')) return close();
      if (hasResult) finish(true, message.result);
      else finish(false, new Error('Player MCP refused the request at the protocol layer.'));
    }
  }

  function send(message) {
    const line = JSON.stringify({ jsonrpc: '2.0', ...message });
    if (line.length > LIMIT) throw new Error('Player MCP request is too large.');
    toBridge.write(`${line}\n`);
  }

  return {
    request(method, params) {
      if (closed || pending) return Promise.reject(new Error('Player MCP stdio is not available.'));
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending = { id, resolve, reject, timer: setTimeout(() => {
          finish(false, new Error('Player MCP did not reply before the local timeout.'));
          close();
        }, timeoutMs) };
        try { send({ id, method, params }); } catch (error) { finish(false, error); close(); }
      });
    },
    initialized() { if (!closed) send({ method: 'notifications/initialized' }); },
    close,
  };
}
