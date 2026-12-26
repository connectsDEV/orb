import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// A private, ordered pipe per match. No command-line arguments or executable paths
// originate from a client or crew. Closing a match revokes all its leases together.
export function openNative(executable) {
  const child = spawn(executable, ['room'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
  });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = [];
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const item of pending.splice(0)) {
      clearTimeout(item.timer);
      item.reject(new Error('Seat controller unavailable.'));
    }
    replies.close();
    child.stdin.destroy();
    if (child.exitCode === null) child.kill();
  }
  for (const stream of [child, child.stdin, child.stdout]) stream.on('error', close);
  child.once('exit', close);
  replies.on('line', (line) => {
    if (!pending.length) return close();
    let reply;
    try {
      reply = JSON.parse(line);
    } catch {
      return close();
    }
    if (typeof reply?.ok !== 'boolean') return close();
    const item = pending.shift();
    clearTimeout(item.timer);
    item.resolve(reply);
  });
  function send(message) {
    if (closed || pending.length >= 16) return Promise.reject(new Error('Controller unavailable.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(close, 5000);
      pending.push({ resolve, reject, timer });
      child.stdin.write(JSON.stringify(message) + '\n');
    });
  }
  return { send, close };
}
