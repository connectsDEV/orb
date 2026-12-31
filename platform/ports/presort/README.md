# Presort — one conveyor pick

[Jared Friedman’s Recycling Sorter (PRESORT)](https://github.com/snowmaker/recycling-sorter/tree/69d4d2c64dc93c977b435c5912c9c06219dd7bc7), created with YC Astra 6.3 as part of How the Bay Works. [Astra listing](https://astra-games.ycombinator.com/g/presort-1jg) · [creator and engine credits](https://github.com/snowmaker/recycling-sorter/blob/69d4d2c64dc93c977b435c5912c9c06219dd7bc7/CREDITS.md) · [integration issue](https://github.com/brianzilla/orbit/issues/96).

## Prepare the source overlay

The [owner’s 1 Jan 2027 NZDT decision](https://github.com/brianzilla/orbit/issues/50#issuecomment-8258788904) and [issue pickup](https://github.com/brianzilla/orbit/issues/96#issuecomment-8258823871) authorize private pinned text inspection, first-party adapter work and offline checks only. The Git tree for the revision above was untruncated; `overlay.json` identifies the reviewed input paths and Git blobs. No upstream checkout, media, generated build, or game code is included here.

From this folder, import the shared materializer into an offline first-party tool:

```js
import { prepareOverlay } from '../overlay.mjs';

const changes = prepareOverlay('presort', blobs);
```

`blobs` is a `Map<string, Buffer>` containing all and only the original bytes of the manifest inputs. The materializer verifies the blobs and returns a map without writing them. The manifest is the exact diff: byte offsets against the pinned blobs, with only `web/game.js` and `scripts/pack.mjs` edited. The map also adds `bagle-adapter.mjs` and `bagle-lease.mjs` in the game root. Do not write the map into an original checkout or serve an upstream repository.

After separate import and operation approval, stage the returned paths over the approved pinned input in an isolated build workspace, keeping all original notices. The upstream no-dependency build uses Node 20 or newer and a POSIX shell (`scripts/build.sh` from the game root), with `scripts/shell.html` linking the entry module and `scripts/pack.mjs` generating `web/index.html`. The packer change allows exactly the two authored root-module edges; nothing else outside `web/` becomes importable. In a later authorized browser rehearsal, serve only reviewed generated output with the trusted host bootstrap on the same page, not the game root, sources, prompts, or raw files. The checked-in upstream `web/index.html` is already packed and cannot exercise this overlay.

## Wire a trusted host

Register before the game module mounts. This is a same-page integration callback, not a public transport or a grant for browser scripts:

```js
document.addEventListener('bagle:presort-ready', () => {
  document.dispatchEvent(new CustomEvent('bagle:presort-connect', {
    detail: { seatId, clock, receive, onDecision },
  }));
}, { once: true });
```

- `seatId` identifies this room's one conveyor-pick seat; `clock()` is a trusted integer-millisecond clock. `receive(controller)` retains the narrow controller privately. The game accepts one connection. Without it, keyboard, taps, and drags work as before.
- Only the trusted host calls `controller.bind({memberId,generation,epoch,expiresAtMs})` and `controller.revoke({memberId,generation,epoch})` after authenticating the current room, seat and member. It can call `expire()` for idle or hidden stations. There is no auto-grant. Do not let remote input choose the room, seat, membership or authority tuple.
- For the authenticated controller only, `offer({memberId,generation,epoch})` provides one `{itemId,windowId,itemName,choices}` or no offer. The two tokens are opaque to consumers, scoped to this station and not proof of authority. The choices are `can`, `plastic`, `paper`, `trash`, `battery`, and `pass`. `itemName` is the ordinary game label; the answer, tutorial hint, game object and debug state are not sent. Keep the game tab and its existing teaching and diagnostic facilities on the trusted side. Do not relay raw game state, browser access, video, or feedback private to another seat.
- `submit({memberId,generation,epoch,sequence},{itemId,windowId,choice})` queues at most one decision from that offer. `true` means queued, not applied. The game alone steps it. Optional `onDecision({itemId,windowId,outcome})` receives `sorted`, `bounced`, or `passed` after a native effect; denied or superseded actions do not report an effect. Route receipts only to the original authorized requester; never retry automatically on silence.

## Native behavior and evidence boundary

In the original game, 1–5 (or A/S/D/F/G), tapping a cart, or dragging send a piece toward a cart. Space skips the current outline and leaves that object on the belt; ordinary downstream handling still applies. A wrong bin sets the original bounce/return arc and correction feedback, and a correct bin updates the native score, pile, and streak. These are observations from source inspection, not a play result.

The overlay offers only the current rendered belt pick while the station is active; local pointer capture, pause, lessons, a stopped line, hidden or unavailable station, or losing the native pick removes the offer. The lease is checked again after the conveyor update; the item and outline window are checked at dispatch and at `sortInto` before its first effect. Local controls can beat a queued remote answer. Choosing pass shares the native skip action, and choosing a bin uses the unaltered sort paths. A local move, an exited pick zone, or an old window for the same piece does not authorize a second action. A bounced piece can be offered again only on a new outline. The reusable creator job is lending a single time-sensitive action to a guest or agent while the creator's game still owns timing and effects. The painted pick zone, single-line focus, native pass semantics, bounce, scoring and teaching all stay Presort-specific.

The scoped first-party checks are `node --test platform/ports/presort/adapter.test.mjs` from Orbit root plus blob/overlay verification. The adapter tests assert the projected data and calls across the native callback seam, not recreated conveyor physics or observed native scoring. After exact owner authorization, compare a pinned baseline with the patched isolated build: verify solo controls, one active guest/agent offer with no answer, a wrong-bin bounce and return, native pass, an out-of-window refusal, and a local/remote race whose score and pulled counter change only once. Check handback or expiry while queued, pause or suspended rendering, and the old window after bounce. Record revisions and artifact/parameter hashes, expected versus observed counters and denial evidence under #96; get independent standards/spec review and an audit verdict before qualification. No native execution or trial is claimed here.

## Notices and exclusions

- Code: [MIT, © 2026 Jared Friedman](https://github.com/snowmaker/recycling-sorter/blob/69d4d2c64dc93c977b435c5912c9c06219dd7bc7/LICENSE). Keep the copyright and permission notice with copies or substantial portions.
- Original art, audio and video as separate creative works: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), per [the pinned asset terms](https://github.com/snowmaker/recycling-sorter/blob/69d4d2c64dc93c977b435c5912c9c06219dd7bc7/LICENSE-ASSETS.md). Credit “Recycling Sorter by Jared Friedman, CC BY 4.0,” link the terms and identify the Bagle changes when authorized to share. The game generates art and all sound procedurally; the pinned notices list no bundled fonts, models, textures or external audio. Do not assume rights to third-party trademarks or imply endorsement.
- Engine: three.js r180, MIT, © 2010–2025 three.js authors. Keep the [pinned engine notice](https://github.com/snowmaker/recycling-sorter/blob/69d4d2c64dc93c977b435c5912c9c06219dd7bc7/web/vendor/THREE-LICENSE.txt) with both vendor modules or their inlined build; retain `CREDITS.md`, `LICENSE`, and `LICENSE-ASSETS.md` without changes.
- Excluded: `media/` stills, footage, audio (including rendered procedural audio), imported game source, vendor code, generated HTML, prompt history and private data. No asset fetching, installation, game/script execution, hosting, capture, publication, or redistribution in this task. [The reported creator consent](https://github.com/brianzilla/orbit/issues/95) is not separate import, operation, publication, payment or redistribution approval. Reopen the affected scope if notices, bytes, retained assets, host or intended use change. A later exact pre-run owner decision under #96 is mandatory; no live operation or external exposure follows from this overlay.
