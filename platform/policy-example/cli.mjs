#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { connectPlayerPolicy } from './index.mjs';

const usage = `Usage: bagle-player-policy <local path to bagle-kit CLI> <loopback origin>

In the trusted host's player UI, select Pair player agent to issue a fresh code.
Set BAGLE_PLAYER_PAIR_CODE from that UI before
launching; do not put the code in a URL or command argument. The policy passes
it only to the local player-MCP subprocess, not to any tool or output.

Commands: observe (inspect seat authority and expiry), act (propose the first
advertised choice), wait (check for the outcome), leave (relinquish the seat).
Closing input also requests handback. Use Stop/withdraw in the trusted player
UI for immediate revocation, or if handback is unconfirmed. The policy does
not reconnect, retry unknown actions, or grant the human a seat itself.
`;

function loopbackOrigin(input) {
  let url;
  try { url = new URL(input); } catch { return; }
  if (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname) &&
      (input === url.origin || input === `${url.origin}/`)) return url.origin;
}

function show(value) {
  // Even IDs are opaque data: never allow them to control a terminal display.
  process.stdout.write(`${JSON.stringify(value).replace(/[^\x20-\x7e]/g, ch =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`);
}

async function run(args) {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage);
    return;
  }
  const origin = loopbackOrigin(args[1]);
  const code = process.env.BAGLE_PLAYER_PAIR_CODE;
  delete process.env.BAGLE_PLAYER_PAIR_CODE;
  if (args.length !== 2 || !origin || !code) {
    process.stderr.write(usage);
    process.exitCode = 1;
    return;
  }
  const child = spawn(process.execPath, [resolve(args[0]), 'player-mcp', origin], {
    env: { BAGLE_PLAYER_PAIR_CODE: code }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  child.once('error', () => child.stdout.destroy());
  let policy;
  let input;
  try {
    policy = await connectPlayerPolicy({ fromBridge: child.stdout, toBridge: child.stdin });
    const tty = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    input = createInterface({ input: process.stdin, ...(tty && { terminal: true, output: process.stderr }), crlfDelay: Infinity });
    input.on('SIGINT', () => input.close());
    if (tty) input.prompt();
    for await (const line of input) {
      const command = line.trim();
      switch (command) {
        case 'observe': show(await policy.observe()); break;
        case 'act': show(await policy.act()); break;
        case 'wait': show(await policy.wait(1000)); break;
        case 'leave': break;
        default: process.stderr.write('Use observe, act, wait, or leave.\n');
      }
      if (command === 'leave') break;
      if (tty) input.prompt();
    }
  } catch {
    process.stderr.write('Player policy session could not continue. Check the trusted player UI.\n');
    process.exitCode = 1;
  } finally {
    input?.close();
    if (policy) {
      const result = await policy.leave();
      show(result);
      if (result.status === 'unknown') process.exitCode = 1;
      policy.close();
    }
    if (child.exitCode === null && child.signalCode === null) {
      const stop = setTimeout(() => child.kill(), 1000);
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
      stop.unref();
      kill.unref();
      child.once('close', () => { clearTimeout(stop); clearTimeout(kill); });
    }
  }
}

await run(process.argv.slice(2));
