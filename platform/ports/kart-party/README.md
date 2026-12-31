# Kart Party: hand off one CPU's item decision

[Issue #91](https://github.com/brianzilla/orbit/issues/91) · [Kart Party source pin](https://github.com/Hum2a/kart-party/tree/18bf6325f1daff6d79be380fcad6602944bdf3b8) · [Source-only owner decision, 1 Jan 2027 NZDT](https://github.com/brianzilla/orbit/issues/50#issuecomment-8258788904) · [Named rights and consent report](https://github.com/brianzilla/orbit/issues/83)

## Creator job and baseline

Let a trusted controller decide when one CPU spends a pickup without replacing steering, drive physics, timing, a human player, or Kart Party's server. Originally, the arcade simulation collects items for CPU karts using the normal item tables, then `cpuShouldUseItem` evaluates the item, skill, seeded race time, collection count, nearby racers, bend and speed. If it chooses use, `applyUsePower` mutates the native race. The same `RaceSession` drives React practice (`apps/web/src/practice/local-race.ts`) and the original `KartRoom` Durable Object (`apps/worker/src/room.ts`).

`overlay.json` is the exact diff against the original blob bytes. It threads a synchronous `CpuItemPolicy` from `RaceSession.tick` through both classic and expanded timeline paths to the existing CPU item branch of `kart-step.ts`. If a policy does not handle the decision, the original `cpuShouldUseItem` branch runs unchanged. On a handled `use`, `kartItemRefusal` checks the current native rules and `applyUsePower` is the only consumer. Native refusals leave inventory alone and do not fall through to a second attempt on that step. The potentially replayed catch-up pass (clock jump longer than the finish grace) runs entirely natively, without consuming an in-memory decision on a discarded timeline. Ordinary ticks and native item rules remain authoritative. No network or host configuration is patched.

## Preparing the source overlay

In Orbit's `platform/ports/kart-party` context, use the materializer with a `Map<string, Buffer>` named `blobs` containing all and only the original bytes named in `overlay.json`:

```js
import { prepareOverlay } from '../overlay.mjs';
const changes = prepareOverlay('kart-party', blobs);
```

The returned map writes nothing. For later, separately authorized integration, apply those paths over the original pinned tree on the reviewed private build host. `bagle-adapter.mjs` and `bagle-lease.mjs` go side by side at the **game root**, not inside `packages/game` or `apps/web/public`. The original two notices and the lock are verification inputs, not edited paths. Do not serve the repository root: an authorized browser practice host bundles the adapter with its source imports via the existing web build, and an authorized server host bundles it privately with the Worker entrypoint. No public static route or new package is needed. Use the original React/Three.js rendering and native `KartRoom`/SQLite paths; do not use the vendor account, routes, production environment or existing rooms.

## Trusted host binding

Attach the adapter from game-owned code to the actual `RaceSession` after it is created, before the relevant decisions. In offline practice this is the session created in `local-race.ts`; on a separately authorized server it is the authoritative `this.session` created or restored inside `KartRoom`, never the browser's projection or guest-intent handler. A JS authority host imports `connectKartParty` from the root `bagle-adapter.mjs` (game-root relative to the host module); it passes the session, the chosen native `driver.playerId` for a racing CPU, and its trusted nondecreasing integer millisecond clock. One CPU tactics port is allowed per session. The port and its authority are not part of the race checkpoint. A fresh session or object restore falls back to native until the host deliberately attaches and grants fresh authority.

```js
const tactics = connectKartParty(session, { playerId: cpuPlayerId, clock });
tactics.bind({ memberId, generation, epoch, expiresAtMs }); // trusted consent only
const pickup = tactics.observe(); // held CPU pickup, or undefined
if (pickup) {
  tactics.submit({ memberId, generation, epoch, sequence }, { ...pickup, decision: 'hold' });
}
// Kart Party's existing session.tick consumes the command at the native CPU decision.
tactics.revoke({ memberId, generation, epoch }); // immediate handback to the seeded CPU
```

`use` and `hold` are the only accepted decisions. Input must echo the race, CPU, item and collection counter reported by `observe`; the adapter checks them against native state both on submission and at the effect point. A successful submission only queues one decision; it is not a receipt for the consumption of a pickup. `hold` applies only to the current pickup under the current lease; a new pickup, accepted `use`, lease expiry, revoke or replacement ends it. A stale pickup or authority cannot apply a native effect from the submitted decision; the game's normal autonomous CPU behavior can still run. The host authenticates and routes to the exact room, session, CPU and member before calling `submit`; a ticket is not a browser credential or portable grant. Only the trusted host calls `bind`, `revoke` or supplies ticket identity. No Bagle role is an upstream human ID or WebSocket input.

## Rights, exclusions and evidence

The pinned `LICENSE` is MIT © 2026 Humza Butt. Retain it and `THIRD_PARTY_NOTICES.md` verbatim with any separately authorized copies. The latter credits the handling structure adapted from `Nathan-Richard-21/mario-kart-js` at `0f7a4305981206193c5efba64bc90755e6e85773`, MIT © 2025 Infinity Cybertech. The notice expressly excludes that project's tracks, models, textures, music, names and other assets; Kart Party's original tracks and art are distinct. The upstream README describes procedural geometry/art and synthesized original audio, not a grant to retain or render that material here. This overlay carries no upstream bytes, assets, music or sound code, icons, screenshots, footage, fonts, public vendored JS, binaries, credentials, account identifiers, private race data or player recordings.

The pinned lock records Three.js `0.187.0`, React/React DOM `19.3.1`, Hono `5.0.3`, and the Cloudflare Vite plugin `1.72.2` as MIT; Wrangler `4.176.0` (and nested `4.171.0`) as MIT OR Apache-2.0; locked workerd packages `1.20261216.1` and `1.20261201.1` as Apache-2.0. Lock metadata is not a distribution review: a later candidate must verify the actual dependency/package notices and runtime/build inputs selected, plus any retained assets and permissions. No Cloudflare service terms, vendor room, media, engine binary, publication, redistribution or private operation grant follows from these source licenses or the reported consent.

Fourteen selected text blobs matched the pinned Git objects in memory. `adapter.test.mjs` exercises the first-party policy seam: one native-use callback, hold and handback, native refusal without a same-step retry, stale collection, wrong race/CPU/member, replay and expiry. That is not evidence of upstream play, an item effect in a race, or a Durable Object run. Before any real test, obtain the separate owner decision for the exact no-egress private build/operation package described in #91, including candidate and parameter hashes, operator, expiry, endpoints, limits, abort and teardown; reject substituted or spent authority before dispatch, and preserve independently checked redacted results. Compare the pinned unmodified offline behavior to the exact overlay on the same authorized fixture. Observe native use and hold, a changed pickup and expired command refused, seeded CPU handback, unchanged solo play, then the same test in a privately authorized isolated `KartRoom`. CPU tactics, pickup identity and the native item rules stay game-specific. No game was imported or executed for this source preparation.
