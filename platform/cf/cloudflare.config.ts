import { bindings, defineConfig, exports } from 'cf/config';

export default defineConfig({
  worker: {
    name: 'bagle-room-conformance',
    entrypoint: './worker.mjs',
    compatibilityDate: '2026-12-23',
    compatibilityFlags: ['nodejs_compat'],
    env: { BAGLE_MODE: bindings.text('loopback') },
    exports: { RoomServer: exports.durableObject({ storage: 'sqlite' }) },
  },
});
