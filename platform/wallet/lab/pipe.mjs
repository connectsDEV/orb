import { once } from 'node:events';
import { createInterface } from 'node:readline';

const sequence = ['auditor', 'register-a', 'register-b', 'deposit', 'merge-a', 'transfer', 'merge-b', 'withdraw', 'finish'];
const encoded = new Set(['register-a', 'register-b', 'transfer', 'withdraw']);
const check = ok => { if (!ok) throw new Error('Private wallet host refused the operation.'); };

/** The trusted operator starts one identity-checked lifecycle.rs process with
 * exclusive pipes. Never put those pipes behind a network listener. */
export function connectWalletHost(child, signal, stop) {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  const closed = once(child, 'close');
  let cursor = 0, busy = false, failed = false, finishing = false;
  const cancel = () => {
    failed = true;
    lines.close();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
  };
  const fail = () => {
    if (failed) return;
    cancel();
    stop();
  };
  child.once('exit', (code, termination) => {
    if (!finishing || code !== 0 || termination !== null) fail();
  });
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  closed.then(([code, termination]) => {
    if (!finishing || code !== 0 || termination !== null) fail();
    signal.removeEventListener('abort', cancel);
  }, fail);
  async function readReply() {
    for (;;) {
      const { value, done } = await replies.next();
      if (done) return null;
      // Libtest also prints the test name and run summary. Never forward them.
      if (value.startsWith('BAGLE ')) return JSON.parse(value.slice(6));
    }
  }
  return async function invoke(step, data) {
    check(!failed && !busy && cursor < sequence.length && step === sequence[cursor]);
    signal.throwIfAborted();
    check(child.exitCode === null && child.signalCode === null);
    busy = true;
    try {
      if (step === 'auditor') check(typeof data === 'string' && /^[a-f0-9]{128}$/.test(data));
      else if (encoded.has(step)) check(typeof data === 'string' && data.length <= 65_536 && /^(?:[a-f0-9]{2})+$/.test(data));
      else check(data === undefined);
      const command = data === undefined ? `${step}\n` : `${step} ${data}\n`;
      finishing = step === 'finish';
      if (finishing) child.stdin.end(command);
      else child.stdin.write(command);
      const result = await readReply();
      check(!failed && result?.step === step);
      if (step === 'finish') {
        check(await readReply() === null);
        const [code, signal] = await closed;
        check(!failed && code === 0 && signal === null && child.stdin.writableFinished);
      }
      cursor++;
      return result;
    } catch {
      fail();
      throw new Error(`Wallet host failed at ${step}.`);
    } finally {
      busy = false;
    }
  };
}
