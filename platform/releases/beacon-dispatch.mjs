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
      const cursor = request.headers.get('x-beacon-cursor');
      const prepared = cursor !== null || action === 'turn' ? await this.ctx.storage.get('turn') : undefined;
      if (cursor !== null && cursor !== prepared?.id) return new Response(null, { status: 409 });
      // An unselected snapshot is invisible, even when another controller call follows.
      const source = cursor === null ? 'null' : prepared.body;
      const retained = cursor === null ? 0 : encoder.encode(source).byteLength;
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
      if (snapshot === undefined) return Response.json({ ...reply, storedBytes: retained }, { status: response.status });
      const next = JSON.stringify(snapshot);
      const size = encoder.encode(next).byteLength;
      if (size > storageBytes) {
        return Response.json({ ...reply, error: 'fixture_storage_quota', storedBytes: retained }, { status: 413 });
      }
      if (action !== 'turn' || cursor !== null || response.status !== 200) return new Response(null, { status: 502 });
      // Beacon permits one fixed turn per revision. At most one immutable snapshot is
      // staged, and a fresh invocation must independently produce it before selection.
      if (prepared && prepared.body !== next) return new Response(null, { status: 502 });
      const proposal = prepared ?? { id: crypto.randomUUID(), body: next };
      if (!prepared) await this.ctx.storage.put('turn', proposal);
      return Response.json({ ...reply, storedBytes: size, proposed: proposal.id });
    });
  }
}
