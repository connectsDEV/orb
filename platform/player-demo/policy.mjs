import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { connectPlayerPolicy } from '../policy-example/index.mjs';

const cli = fileURLToPath(new URL('../../kit/cli.mjs', import.meta.url));
export const playerArgs = origin => [cli, 'player-mcp', origin];
export const playerEnv = code => ({ BAGLE_PLAYER_PAIR_CODE: code,
  ...Object.fromEntries(['SystemRoot', 'WINDIR'].filter(key => process.env[key]).map(key => [key, process.env[key]])),
});

export async function launchPolicy(origin, code) {
  const child = spawn(process.execPath, playerArgs(origin), { env: playerEnv(code), stdio: ['pipe', 'pipe', 'pipe'] });
  code = undefined;
  const exited = once(child, 'close');
  // Bridge diagnostics are deliberately not copied to the policy transcript.
  child.stderr.resume();
  try {
    const policy = await connectPlayerPolicy({ fromBridge: child.stdout, toBridge: child.stdin });
    return { policy, async close() { policy.close(); await exited; } };
  } catch (error) {
    child.kill();
    await exited.catch(() => {});
    throw error;
  }
}

if (import.meta.main) {
  let code = process.env.BAGLE_PLAYER_PAIR_CODE;
  delete process.env.BAGLE_PLAYER_PAIR_CODE;
  const [, , origin, ...extra] = process.argv;
  if (!origin || extra.length || !/^[A-Za-z0-9_-]{43}$/.test(code ?? '')) {
    console.error('Set BAGLE_PLAYER_PAIR_CODE privately; run node platform/player-demo/policy.mjs <loopback-origin>.');
    process.exitCode = 2;
  } else {
    try {
      const connecting = launchPolicy(origin, code);
      code = undefined;
      const { policy, close } = await connecting;
      try {
        const view = await policy.observe();
        console.log('Seat scope:', view);
        if (view.status === 'observed') {
          console.log('Policy action:', await policy.act());
          console.log('Select Stop / take back seat in the trusted player tab.');
          for (;;) {
            const state = await policy.wait(1000);
            if (state.outcome || state.status !== 'observed') console.log('Policy observation:', state);
            if (state.status !== 'observed') break;
          }
          console.log('Stale policy action:', await policy.act());
        }
      } finally { await close(); }
    } catch {
      console.error('Player policy could not connect or lost the local bridge. Check the trusted player UI.');
      process.exitCode = 1;
    }
  }
}
