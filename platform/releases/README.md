# Local creator releases

`index.mjs` exposes `openReleaseController` for Node 26. It packages explicitly reviewed bytes into a tenant/game-scoped, versioned artifact and exercises private preview, admission, promotion, drain and recovery locally. The default controller never executes artifact code. The separately authorized, first-party-only Beacon trial below is the only execution binding; neither mode accepts creator-supplied executable code.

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

Declare every public and server file. `plan` compares manifests only. After checking the reviewed bytes, the inert `build` checks JavaScript imports, re-exports and literal dynamic imports, plus public HTML scripts, stylesheets and module preloads. Reference exact paths on the same side of the public/server boundary. Computed imports, remote URLs, import maps and missing targets are refused. Server packages need exact `{ name, version, bytes, sha256 }` entries and a matching map of `Buffer` inputs keyed by name. No package installation, subpath guessing or inspection of archive internals occurs.

Reviewed JavaScript (including inline scripts) cannot reference `process`, `global.process`, `globalThis.process` or `import.meta.env`. Use explicit non-secret inputs instead. The check rejects shadowed `process` bindings, unknown computed keys on `global`, `globalThis` and `import.meta`, and named `process` access on `window`, `self` and `this` (even inside methods). Ordinary data fields such as `job.process`, export names and `import.meta.url` still work. A refusal is `unreviewed_dependency`. This is a source check, not a sandbox: indirect or dynamic browser access, runtime globals and dependency internals still require isolated execution with secrets withheld.

Use scripts for event listeners. The inert `build` refuses inline `on*` attributes, JavaScript navigation URLs, automatic refresh, declarative SVG animations and embedded documents (`iframe`, `frame`, `object`, `embed`). This static check does not cover CSS resources, runtime requests or containment. Both preview phases still require independent reads of every declared public file. Changes to server bytes, dependency bytes or review baseline require fresh review. A version cannot be rebound to different bytes after discard.

`status` reports the local active/staged/fallback artifact and stage check. New local admissions follow the active artifact. Existing tickets pin their build through a drain. `fail(operator, scope, artifact)` abandons a failed stage without switching routes or fences a failed active build and restores the fallback (otherwise admission closes). `rollback` deliberately restores the fallback and drains the replaced build instead of revoking its established tickets. Use `finishDrain` after old live tickets end, expire or are revoked. `discard` removes inactive artifact bytes, but not the version pin, and does not remove a retained fallback. `authority.revoke(scope, token)` also disables any tickets minted under a revoked role credential. Reclaimed tickets never become valid again.

The controller bounds retained bytes, artifact entries and versions, concurrent tickets and retained grants per tenant. Authorized `build`, `preview`/`admit`, and `invoke` attempts use separate fixed-window tenant counters; failed attempts spend their slot too. Limits and origin policy are pinned for an existing database. Byte-work bounds apply to local reads, not runtime CPU. An authenticated transport and deployment would require their own request and filesystem limits.

## Play two trusted local releases (#161)

Use `node platform/releases/trusted-preview.mjs` from the private root with Node 26 and the approved offline parser lock. Use a private stdin pipe, not a shell argument, command history or a recorded terminal. Send one command per line; read one JSON line with `result` or `error` and host `elapsedMs`. Send `quit` or close stdin to destroy the in-memory projects and listeners. Start a fresh run after 30 minutes. No project, binary, build script, network service or credential configuration is accepted.

Use `alpha select <artifact-id>` to target a previously built version before a preview or drain. Selection is local to that project's operator session; it neither promotes the version nor changes new player admissions.

1. Send `alpha plan 1.0.0`. Review the file hashes and changes against the [page](trusted-beacon.html), [Beacon rules](../room/beacon/game.mjs), [protocol](../room/protocol.mjs) and revision below. Record `id` (artifact), `base`, `reviewId` and `manifest`. `alpha build <reviewId>` approves **that** review and packages its bytes. This local operator exercises separate controller roles, not independent human review.
2. Send `alpha preview <code>`. For every preview or admission generate a fresh 16 random bytes as 32 lowercase hex characters (Node: `randomBytes(16).toString('hex')`). Keep the value in memory; never log it. Open the returned IPv4 loopback `url` in a fresh tab, enter that pairing code and choose **Play**. Compare the displayed tenant, version, seat and artifact with the plan. Choose **Push**: cell 4 moves to 3 for seat L. **Hold** consumes a turn without moving.
3. Send `alpha stage`, then repeat `alpha preview <new-code>` in another tab and play again. The old tab should show **Access ended** on its next move. Send `alpha promote`. `alpha status` reports active, staged and fallback IDs and artifact states. Repeat steps 1–3 with `beta` instead of `alpha`, then `beta admit <new-code>` and keep that game open after one push.
4. Repeat steps 1–3 for `alpha plan 1.0.1`. Only `revision.json` changes: `{"version":"1.0.0","seat":"L"}` → `{"version":"1.0.1","seat":"R"}`. Push now moves 4 → 5. Use `alpha admit <new-code>` to start an active match, push once and keep the tab open.
5. Time `alpha rollback` through the next `alpha admit <new-code>` showing the original artifact and a playable L seat. Record wall time separately from the command's host timing. `alpha drain` must refuse while the R match remains open. Push three more times in the pinned R tab: expect cell 8, **Finished: R · Ticket ended**. `alpha drain` can now retire the second build. Closing a tab alone does not release a ticket.
6. Deliberately send `alpha fail` (targets the stage if present, otherwise active). With no fallback left, Alpha closes to new admissions and the restored L tab loses access. Push in the existing Beta tab; its board and artifact should continue unchanged except for that move. These are expected outcomes, not recorded browser results.

Each pairing opens one document on a dedicated loopback port. No role token, controller ticket, private file, execution operation or operator command is exposed to the browser. Only the pairing form is public. Each move checks the admitted revision again. Revocation cannot erase previously downloaded public bytes. The game runs locally in the browser using the public Beacon exchange with a simulated clock and an empty opposing seat. Admission, read checks and drain are real controller operations; turns and completion are **not** server-attested. The controller checks public reads, not whether a person exercised the game. Use a trusted local machine and clean browser profile only. This is neither containment nor a creator sidecar, independent author trial, managed host or qualification. Do not use this with untrusted content. [Isolation](https://github.com/brianzilla/orbit/issues/78) remains required.

## Approved local Beacon exercise (#78)

Run only on the authorized Windows x64 trial host using the retained standalone workerd 1.20261223.1. From the repository root in PowerShell:

```powershell
$env:BAGLE_BEACON_WORKERD = (Resolve-Path '.\platform\rooms\node_modules\@cloudflare\workerd-windows-64\bin\workerd.exe').Path
try { node --test platform/releases/beacon-trial.test.mjs } finally { Remove-Item Env:BAGLE_BEACON_WORKERD }
```

This checks the binary SHA-256 (`b1dd7d6ca3360af0a00dd9a87c4ae027abdeb786e0ce90c01007d534d79dd12c`) and first-party source digests before launch. The runner starts standalone with `serve --experimental beacon.capnp beaconTrial`, directly, in a fresh temporary directory with only an IPv4 loopback listener, then stops it and cleans up. It does not install anything, invoke a shell, contact a provider, open a browser or run externally supplied modules. The outbound test uses only a denied internal service, not a network egress probe.

Use `startBeaconTrial(absoluteWorkerdPath)` and pass the returned object as `beaconTrial` to `openReleaseController`. Register `trial.definition` for `alpha/beacon` and `beta/beacon`; `trial.candidate('1.0.0')` and `trial.candidate('1.0.1')` supply the two exact manifests and byte maps for the existing plan/approve/build flow. `await releases.invoke(ticket.token, scope, { origin: ticket.origin, op: 'execute', path: 'board' })` is the read-only runtime check; both private preview and staged preview require it plus the public page read. Stage and promotion revoke their old preview tickets. Live tickets can run a fixed Beacon turn and the trial checks; arbitrary paths, modules, dependencies, payloads and privileged bindings are not allowed. Close the controller and `await trial.close()` when done.

The public-seam trial expects four independently keyed tenant/version workers and stores: fresh boards at cell 4, an Alpha 1.0.0 push to 3, an Alpha 1.0.1 push to 5, and Beta unaffected by Alpha. The second candidate's failed live canary (503) fences its tickets and restores Alpha's original board; a deliberate Beta rollback preserves its admitted draining ticket until it ends. Expect internal outbound denial (403), revoked tickets and secret/shell/storage operations refused, a fixture snapshot over 4 KiB rejected without overwriting the board, and attempt 33 denied in Alpha's request window while Beta still serves. The test prints loopback timings, reviewed artifact bytes, retained snapshot bytes and the result of one fixed 256 KiB workload. These are trial measurements, not cost or production capacity.

The controller checks the total reviewed server bytes against its local work budget before loading any execution blobs. A turn stays provisional until the controller revalidates the grant: revocation during a turn leaves the visible board unchanged. The stores are per-key, in-memory Durable Object stores; closing workerd destroys them, and closing the controller forgets which snapshots it selected. The configured 32 MiB isolate memory limit is not stress-tested. The 4 KiB fixture snapshot bound and controller request quotas are not native disk or CPU ceilings. The trial establishes no standalone CPU or disk quota, per-tenant VM isolation, OS-level network isolation, independent build VM, supported-host verdict or managed availability.

`executionPlan` remains an unsigned set of production containment requirements, not proof or a deployment instruction. Other execution remains `isolation_unavailable`. Managed JS/Wasm needs authorized [Dynamic Worker limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/), restricted bindings and no outbound fetch. Self-hosted untrusted code needs a separate VM per tenant, dedicated native simulation, isolated reviewed builds and enforced CPU, memory, disk, network and ingress limits. Both require independent origin, credential, denial, cleanup and recovery evidence before claiming availability.

## Offline checks

Use the private controller's locked parsers (`npm ci --offline --prefix platform/releases --ignore-scripts --no-audit --no-fund` in an approved disposable checkout). From the repository root run `node --test platform/releases/releases.test.mjs platform/releases/trusted-preview.test.mjs`. The preview tests open disposable loopback listeners without a browser. They do not run the separate standalone trial.
