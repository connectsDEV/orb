import { readFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { definition } from './game.mjs';

async function check(origin) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(origin)) throw new Error('missing host: pass the loopback URL printed by npm start');
  for (const name of ['@bagle/room', '@bagle/lobby']) {
    const manifest = JSON.parse(await readFile(findPackageJSON(name, import.meta.url), 'utf8'));
    if (manifest.name !== name || manifest.version !== '0.2.0') throw new Error(`version mismatch: expected ${name} 0.2.0`);
  }
  const { ROOM_VERSION } = await import('@bagle/room');
  const options = { signal: AbortSignal.timeout(3000), redirect: 'error' };
  const profile = await fetch(new URL('/profile.json', origin), options).then(r => r.json()).catch(() => null);
  if (!profile?.gameId) throw new Error('missing host: no multiplayer profile');
  if (profile.protocol !== ROOM_VERSION || profile.room !== '0.2.0' || profile.lobby !== '0.2.0' ||
      profile.gameId !== definition.gameId || profile.definitionVersion !== definition.definitionVersion) {
    throw new Error('version mismatch: incompatible host or game definition');
  }
  const response = await fetch(new URL('/api/ready', origin), { ...options, method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: '{"ready":true}' });
  if (response.status !== 401 || (await response.json()).error !== 'unauthenticated') throw new Error('missing host: no protected lobby');
  console.log(`${ROOM_VERSION} · ${profile.gameId} ${profile.definitionVersion} · protected lobby available, play not verified`);
}

try { await check(process.argv[2]); }
catch (error) { console.error(error.message); process.exitCode = 1; }
