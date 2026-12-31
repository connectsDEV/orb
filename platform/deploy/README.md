# Private self-host and creator Cloudflare releases

Use an owner-reviewed, immutable local `bagle.json` staging directory and the [kit project format](../../kit/README.md). Run from the private checkout with Node 26.13.1 and the **existing** locked parser dependencies staged in `platform/releases`. No provider CLI, credentials or account. The preview is for trusted public assets only. It is not a sandbox: inspect scripts, navigation, CSS, data and licenses yourself. No third-party game or untrusted build is authorized.

## Review, package, preview

```sh
node platform/deploy/cli.mjs plan self ./first
node platform/deploy/cli.mjs plan cloudflare ./first
```

Retain each **digest** separately after reviewing its unsigned plan. The digest covers the normalized target, scope, file hashes and visibility, baseline, migration, limits and route changes. It is neither a signature nor the narrower controller `reviewId`. Substituting a directory, changed byte, target or prior release invalidates approval. With each matching digest, one command starts that preview:

```sh
node platform/deploy/cli.mjs preview self ./first SELF_DIGEST
node platform/deploy/cli.mjs preview cloudflare ./first CLOUD_DIGEST
```

Open the printed loopback URL. Stop with Ctrl+C; the disposable controller expires after 30 minutes. The preview uses the kit listener, per-ticket public reads and restrictive CSP. Supply separate same-origin scripts and styles, not inline code. The listener never serves the server payload or accepts operator commands. Keep other local processes trusted. An HTTP loopback preview does **not** satisfy a release's TLS requirement.

```sh
node platform/deploy/cli.mjs pack self ./first SELF_DIGEST > first.private.json
node platform/deploy/cli.mjs plan self ./second ./first
node platform/deploy/cli.mjs pack self ./second SECOND_DIGEST ./first > second.private.json
node platform/deploy/cli.mjs preview self ./second SECOND_DIGEST ./first SELF_DIGEST
```

Use byte-preserving redirection, outside the source tree. Repeat with `cloudflare` and its own digests. For the same immutable inputs on both hosts set descriptor `base` to `null` and pass the previous directory explicitly. An embedded kit baseline must match the target and prior artifact. Rehearsing the pair starts from an initial build with no baseline. Never publish the archive: it contains **both** private server and public files. JSON maps paths to base64 bytes; no links, extraction commands, timestamps, generated keys or machine paths. `plan` only inspects and hashes, `pack` writes only stdout, and neither opens a listener or creates release state.

The self package describes private reverse-proxy ingress, one loopback Node listener, versioned assets and single-writer SQLite. The Cloudflare package describes private Worker ingress, static asset and RoomServer SQLite bindings, compatibility pins and the initial class migration. These are **unsigned inputs for review**, not runnable provider configuration. Do not apply them. Before any separate deployment, require isolated execution, approved private domains instead of `.test`, exact channel Origin/Host and verified HTTPS/WSS, no open routes or direct asset bypass, authenticated access, scoped storage and capacity enforcement. `requirements` is the kit isolation contract; `localCapacity` is the trusted static controller budget, not measured capacity or a service guarantee. Preserve the room schema and old build namespace through drain. Changes requiring destructive migration need a different plan.

## Local rollback through the public interface

In a trusted Node operator process, import `captureBundle`, `readBundle` and `openDeployment` from `./index.mjs`. `captureBundle(directory, target, previousBundle?)` returns `{ plan, digest, archive(approvedDigest) }`. Or load the detached package against the digest retained at review, **not** a value learned from the file:

```js
const first = readBundle(firstText, firstApproval);
const second = readBundle(secondText, secondApproval, first);
const host = openDeployment(first);
try {
  for (const [bundle, approval] of [[first, firstApproval], [second, secondApproval]]) {
    host.build(bundle, approval);
    host.activate(bundle, approval);
  }
  const room = host.admit();
  const change = host.reviewRollback(); // display expectedActive, restore and both package digests
  host.rollback(operatorReviewedDigest); // separate approval of change.digest
  const fresh = host.admit();
  room.read(second.plan.snapshot.definition.preview); // second, even after rollback
  fresh.read(first.plan.snapshot.definition.preview); // first
  room.end();
  host.drain(room.artifact); // refuses until all second-build admissions finish or expire
  fresh.end();
} finally { await host.close(); }
```

`host.status()` exposes the controller state. `activate` verifies all public bytes before and after staging. Close any `await host.preview(bundle)` listener before activation. The local operator holds all four roles; this does not authenticate an independent reviewer. No live admission, migration or spending is performed.

## Controlled Beacon loss exercise

Only with an explicit local trial grant, use the pinned Windows Node and Git OpenSSL hashes and the kit's locked `ws` 8.23.4 installed in that kit. Choose one invocation, not both:

```sh
BAGLE_DEPLOY_TLS_TEST=1 node --test platform/deploy/authority.test.mjs
# Operator report instead of the test:
BAGLE_DEPLOY_TLS_TEST=1 node platform/deploy/rehearse.mjs
```

The exercise uses the reviewed original Beacon and protocol pins, a self package, a real assigned Room v2 scope and a separate fixed Node sidecar process. Only the broker and sidecar see the 15-second single-use assignment. The engine receives protocol requests over private IPC, never a grant or key. The child opens outbound WSS to the ephemeral IPv4 loopback game listener, verifies the one-day RSA-2048 certificate with private client trust, and sends credentials only in its first frame. No Worker calls localhost. The key files are unlinked after generation; teardown closes the listener, children and journals, wipes the key buffer and removes the disposable directory. No machine trust change.

The command prints participant views to stderr and the final report to stdout. `rehearseBeacon({ onView })` delivers the same views. The participant listens on a private match-lifetime channel independent of the replaceable room connection. Loss clears the board and blocks actions; only a successful participant resume supplies a fresh board. An interruption remains visible even if no room can be restored.

After one committed push and a confirmed cut the exercise kills the sidecar, attempts the old assignment, injects a stale epoch on an event-bearing input response, restores fresh game state from the confirmed cut, resumes the participant and checks the original receipt. Losing the cut must interrupt, not award a result. No reward, payment, billing or signing system is connected. This is process separation for trusted local code, **not** VM isolation, a native engine, remote failover, or a managed availability claim.

Ordinary focused checks: `node --test platform/deploy/deploy.test.mjs`. The controlled fixture does not count as the required developer-supplied non-showcase project, two-build review and rollback rehearsal.

## Private discovery and remix

`node --test platform/deploy/catalog.test.mjs` exercises two creators and a reader against real local release controllers. Use `openCatalog()` from `./catalog.mjs` in a trusted host only. It holds one in-memory private group; keep the catalog and deployments local, and give each authenticated participant only their own `enroll(alias)` result. A profile is a public alias inside this group, never a player identity.

Register a reviewed active release with `catalog.register(member, { deployment, bundle, digest }, { title })`. Verify the owner, public content, attribution and licenses independently before registration. Registration is private until `member.share(id)`; `withdraw(id)` hides it again. `discover()` exposes only listing metadata and credit. `join(id)` admits the exact active build and provides public reads only; always call `end()`.

Omitting `license` means play only. Set `license: 'CC-BY-4.0'` only with a verified grant covering **every** public file. `member.remix(id)` returns editable public bytes and source credit. Preserve the license, original credit, changes and attribution in the new work. Review and build the changed project separately, then register it with `from` set to the original draft. The host must check actual provenance; the catalog cannot detect unreported copying. It retains lineage, not server files, private room state or membership credentials.

`block(alias)` separates members in both directions. `report(id)` queues a private report for `catalog.reports()`; host `takedown(id)` or owner `remove(id)` removes the listing and descendants. Catalog reads recheck access, including through forks. Removal cannot recall downloaded copies, delete the underlying deployment or revoke rights already granted. No public registry, persistent moderation or remote hosting.

## Two reviewed projects on local workerd

With a separate local grant, the same TLS prerequisites and the [pinned standalone executable](../releases/beacon-binding.mjs) (`@cloudflare/workerd-windows-64` 1.20261223.1), run from Orbit:

```sh
BAGLE_DEPLOY_TLS_TEST=1 BAGLE_BEACON_WORKERD="$WORKERD_EXE" node platform/deploy/managed.mjs
```

Use an absolute executable path. The private host checks both preview stages over loopback and runs only the reviewed Beacon revisions. Beta stays connected while Alpha rolls back new joins, drains the previous build, recovers a turn, loses its checkpoint and is suspended, restored and deleted. The JSON report contains artifact digests and public outcomes, not access grants. The room simulation and release worker have separate state. Tenant backup restores registrations, not release bytes or game saves. This exercise does not deploy a service or establish hostile-code isolation or hard CPU limits.
