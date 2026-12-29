# Local creator releases

`index.mjs` exposes `openReleaseController` for Node 26. It packages explicitly reviewed bytes into a tenant/game-scoped, versioned artifact and exercises private preview, admission, promotion, drain and recovery locally. It is not a game host, package installer, HTTP server or JavaScript/Wasm sandbox.

## Start a local controller

```js
import { createHash } from 'node:crypto';
import { openReleaseController } from './platform/releases/index.mjs';

const scope = { tenantId: 'studio', gameId: 'board' };
const host = openReleaseController({
  database: ':memory:', // Use a private filesystem path to reopen after restart.
  gameDomain: 'studio-games.test',
  controlOrigins: {
    console: 'https://console.studio.test',
    identity: 'https://identity.studio.test',
    signer: 'https://signer.studio.test',
    operator: 'https://operator.studio.test',
  },
});
const { authority, releases } = host;
authority.register(scope, { runtime: 'managed-js', entry: 'server.mjs', preview: 'index.html' });
const creator = authority.issue(scope, 'creator', 60_000).token;
const reviewer = authority.issue(scope, 'reviewer', 60_000).token;
const operator = authority.issue(scope, 'operator', 60_000).token;
const player = authority.issue(scope, 'player', 60_000).token;

// Supply bytes from the trusted local project; the controller never opens project paths.
const files = { 'server.mjs': Buffer.from('// inert example'), 'index.html': Buffer.from('<p>Board</p>') };
const manifest = {
  version: '1.0.0',
  files: Object.entries(files).map(([path, bytes]) => ({
    path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    visibility: path === 'index.html' ? 'public' : 'server',
  })),
  dependencies: [],
};
const review = releases.plan(creator, scope, manifest);
// Give review.changes, the manifest and the exact byte inputs to the independent reviewer.
releases.approve(reviewer, scope, manifest, review.reviewId);
const { artifact } = releases.build(creator, scope, manifest, { files, dependencies: {} });

function checkPublicFiles() {
  const ticket = releases.preview(creator, scope, artifact);
  for (const { path, visibility } of manifest.files) {
    if (visibility === 'public') releases.invoke(ticket.token, scope, { origin: ticket.origin, op: 'read', path });
  }
}
checkPublicFiles();
releases.stage(operator, scope, artifact);
checkPublicFiles(); // Fresh ticket and fresh reads of the entire reviewed public file set.
releases.promote(operator, scope, artifact);
const live = releases.admit(player, scope);
releases.invoke(live.token, scope, { origin: live.origin, op: 'read', path: 'index.html' });
releases.end(live.token, scope);
host.close();
```

Keep `authority`, the database and its files private to the trusted host. Provision roles separately; a creator can propose and build, a reviewer approves an exact diff, and an operator changes routing. Never send role credentials to a browser or put tickets in a URL or log. `ticket.origin` is an expected origin, not a running server. The local test calls `invoke` directly. A future transport must authenticate callers, bound incoming bodies before decoding and pass origins from its own verified request context, not trust an origin inside a client-supplied body.

Declare the complete public file set, including transitive static imports. For an offline preview the controller reads and hash-checks every declared public file independently in both phases; it does not interpret HTML/JS, discover imports, or exercise dynamic game endpoints. Dependency entries are `{ name, version, bytes, sha256 }` for exact versions, with an equally exact map of `Buffer` inputs keyed by name. Review the entire dependency closure; the controller stores reviewed dependency bytes but does not resolve, unpack or install them. Changes to server bytes, dependency bytes, or review baseline require a fresh review. A version cannot be rebound to different bytes after discard.

`status` reports the local active/staged/fallback artifact and stage check. New local admissions follow the active artifact. Existing tickets pin their build through a drain. `fail(operator, scope, artifact)` abandons a failed stage without switching routes or fences a failed active build and restores the fallback (otherwise admission closes). `rollback` deliberately restores the fallback and drains the replaced build instead of revoking its established tickets. Use `finishDrain` after old live tickets end, expire or are revoked. `discard` removes inactive artifact bytes, but not the version pin, and does not remove a retained fallback. `authority.revoke(scope, token)` also disables any tickets minted under a revoked role credential. Reclaimed tickets never become valid again.

The controller bounds retained bytes, artifact entries and versions, concurrent tickets and retained grants per tenant. Authorized `build`, `preview`/`admit`, and `invoke` attempts use separate fixed-window tenant counters; failed attempts spend their slot too. Limits and origin policy are pinned for an existing database. Byte-work bounds apply to local reads, not runtime CPU. An authenticated transport and deployment would require their own request and filesystem limits.

## Execution is unavailable here

`executionPlan` is an unsigned set of containment requirements, not proof or a deployment instruction. `invoke(..., { op: 'execute', ... })` fails with `isolation_unavailable`. Actual builds require an authorized ephemeral VM worker with a pinned toolchain, read-only reviewed inputs, a reviewed full lock closure, no lifecycle scripts, no credentials or egress, and enforced workspace/compute limits. For managed JS/Wasm, an authorized Cloudflare account with Dynamic Workers must enforce [CPU and subrequest limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/), restricted bindings and no outbound fetch. Self-hosting requires a separate VM trust domain per tenant, a dedicated VM for native simulation, enforced CPU/memory/disk/network and ingress limits, and no operator keys or databases in guest reach. Verify separate browser origins and credential/cookie policy, denial and kill behavior, cleanup and failure recovery on the actual host under a separately authorized rehearsal before making any execution or availability claim.

## Scoped check

From the repository root: `node --test platform/releases/releases.test.mjs`. This reads pinned Council HTML/CSS/modules and its public Bagle client module as bytes, without starting a browser, game, host or dependency install.
