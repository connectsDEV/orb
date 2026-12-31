# Private game-side control overlays

These are source preparations, not game copies or release packages. The original host owns authentication, the authoritative simulation, and confirmation of effects. Do not import or run a game based on a passed source check.

## Review a change in memory

A trusted source reviewer chooses a name in `selections` from `overlay.mjs`. Load exactly the original Git blob bytes named by that port's `overlay.json` at the selected commit. Match each path and object ID to the commit tree independently; the SHA-1 object name only identifies a Git blob. Keep CRLF, BOM and the final newline intact. The code does not fetch anything or invoke upstream tools.

```js
import { prepareOverlay } from './overlay.mjs';

// blobs: Map from each manifest path to its original Buffer, including notices.
const changes = prepareOverlay('presort', blobs);
```

`changes` contains only changed source paths and two first-party modules at the selected game root. Offsets are zero-based UTF-8 **bytes** in the original version, never line numbers or coordinates in a previous edit. A later separately approved build must check that the two added paths are vacant, preserve all required notices and attribution, apply the returned changes as a unit, and serve only specifically approved client resources. Never publish the whole source tree. Removing the overlay and its two modules restores the original bytes; no installed dependency is required to compute it.

## Feed a game-owned control

A trusted coordinator supplies one `controlPort` for one game instance and seat. The registered binding, not a client-supplied seat ID, selects the port. Bind after a confirmed Room claim. The host supplies the authenticated member ID, positive seat generation, positive connection epoch and an exclusive deadline in milliseconds on the same monotonic clock. An epoch change on the same member and generation can shorten the term but never extend it. Revoke before granting a replacement. A generation is never reusable after expiry or withdrawal; do not rebuild the port to reset a fence.

The host stamps an input with `{ memberId, generation, epoch, sequence }`. `submit` accepts one pending input; it does **not** confirm an effect. Pass only adapter-validated immutable data, never a client callback. `step` runs on the original game's turn or frame, rechecks time and retires the input before handing it to the game. The game rechecks eligibility and owns the outcome. A lost return is unknown, not permission to reapply. Reconcile an irreversible move by its original operation ID in the host, never by minting another ticket. Call `expire` during idle frames as well as during play. Each adapter defines its own neutral controls or native fallback.

The first-party checks exercise control and admission behavior, not actual gameplay or an independent creator trial. In-memory state does not survive restart; the trusted Room and game journals remain authoritative. Private source, artwork, licenses, ports and engines have separate permissions. The source manifest is not a redistribution grant.
