import { DurableObject } from 'cloudflare:workers';

const route = /^\/beacon\/(alpha|beta)\/(1\.0\.[01])\/(board|turn|denied|work|capacity|canary)$/;
const storageBytes = 4096;
const encoder = new TextEncoder();
const keyOf = (tenant, version) => `beacon:${tenant}:${version}`;

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.search) return new Response(null, { status: 404 });
    if (url.pathname === '/ready') return new Response(env.TRIAL_READY);
    if (request.headers.get('x-beacon-trial') !== env.TRIAL_NONCE) return new Response(null, { status: 404 });
    const match = route.exec(url.pathname);
    if (!match) return new Response(null, { status: 404 });
    const [, tenant, version] = match;
    return env.STORE.get(env.STORE.idFromName(keyOf(tenant, version))).fetch(request);
  },
};

export class BeaconStore extends DurableObject {
  fetch(request) {
    const [, tenant, version, action] = route.exec(new URL(request.url).pathname);
    const key = keyOf(tenant, version);
    // These objects are addressed only by the dispatcher's fixed tenant/revision matrix.
    return this.ctx.blockConcurrencyWhile(async () => {
      const source = await this.ctx.storage.get('board') ?? 'null';
      const worker = this.env.LOADER.get(key, () => ({
        compatibilityDate: '2026-12-23',
        mainModule: 'beacon-entry.mjs',
        modules: {
          'beacon-entry.mjs': { js: this.env.ENTRY },
          'beacon-game.mjs': { js: this.env.GAME },
          '@bagle/room': { js: this.env.PROTOCOL },
          'revision.mjs': { js: version === '1.0.0' ? this.env.REVISION_ONE : this.env.REVISION_TWO },
        },
        env: { TENANT: tenant, KEY: key },
        globalOutbound: this.env.DENIED,
      }));
      const response = await worker.getEntrypoint().fetch(`http://127.0.0.1/${action}`, { method: 'POST', body: source });
      if (response.status !== 200 && response.status !== 503) return new Response(null, { status: 502 });
      const { snapshot, ...reply } = await response.json();
      if (reply.key !== key || reply.tenant !== tenant || reply.version !== version) return new Response(null, { status: 502 });
      let retained = source;
      if (snapshot !== undefined) {
        const next = JSON.stringify(snapshot);
        if (encoder.encode(next).byteLength > storageBytes) {
          return Response.json({ ...reply, error: 'fixture_storage_quota', storedBytes: source === 'null' ? 0 : encoder.encode(source).byteLength },
            { status: 413 });
        }
        await this.ctx.storage.put('board', next);
        retained = next;
      }
      return Response.json({ ...reply, storedBytes: retained === 'null' ? 0 : encoder.encode(retained).byteLength }, { status: response.status });
    });
  }
}
