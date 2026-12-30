import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openLastLight } from './host.mjs';

function bundle(entry, ...args) {
  const body = execFileSync(join(import.meta.dirname, 'node_modules/@esbuild/win32-x64/esbuild.exe'), [entry,
    '--bundle', '--platform=browser', '--main-fields=module,browser,main', '--format=iife', '--minify',
    '--legal-comments=inline', ...args], { cwd: import.meta.dirname, maxBuffer: 8 * 1024 * 1024 });
  console.log(entry, createHash('sha256').update(body).digest('hex'));
  return { type: 'text/javascript', body };
}
const lobby = await openLastLight([
  ['/play.mjs', bundle('switch.mjs')],
  ['/phaser.mjs', bundle('phaser.mjs', '--global-name=lastLight')],
  ['/phaser.html', { type: 'text/html', embedded: true, body: `<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><title>Last Light · Phaser</title><link rel="stylesheet" href="/style.css">
    <script defer src="/phaser.mjs"></script></head><body class="beacon-page"><main class="bagle-lobby"></main></body></html>` }],
]);
console.log(lobby.url);
process.once('SIGINT', () => void lobby.close());
process.once('SIGTERM', () => void lobby.close());
