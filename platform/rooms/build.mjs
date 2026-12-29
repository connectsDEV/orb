import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const modules = process.env.BAGLE_ROOMS_NODE_MODULES ? resolve(process.env.BAGLE_ROOMS_NODE_MODULES) : join(root, 'node_modules');
const outdir = process.argv[2] ? resolve(process.argv[2]) : join(root, 'dist');
const entrypoint = process.argv[3] ? resolve(process.argv[3]) : join(root, 'beacon-worker.mjs');
const fromToolchain = createRequire(join(modules, '..', 'package.json'));
// Use Wrangler's reviewed, locked esbuild dependency, not a separately resolved bundler.
const fromWrangler = createRequire(fromToolchain.resolve('wrangler/package.json'));
const { build } = fromWrangler('esbuild');
const options = { absWorkingDir: root, bundle: true, format: 'esm', logLevel: 'warning', nodePaths: [modules],
  legalComments: 'inline' };
await Promise.all([
  build({ ...options, entryPoints: [entrypoint], platform: 'neutral', target: 'es2024',
    mainFields: ['module', 'main'], external: ['cloudflare:*', 'node:*'], outfile: join(outdir, 'worker.mjs') }),
  build({ ...options, entryPoints: ['client-entry.mjs'], platform: 'browser', target: 'es2024',
    outfile: join(outdir, 'client.mjs') }),
]);