# Turbo Tots Kart — Room v2 source overlay

This private overlay is not a playable package, an editor result, or a change to the reusable kit. Turbo Tots Kart is © 2026 Jaineil Rana (JaKing), [MIT](LICENSE.upstream). Preserve the original license in the game. The [approved source, attribution and exclusion rules](https://github.com/brianzilla/orbit/issues/84#issuecomment-8241349492) remain in force. The [source-only decision](https://github.com/brianzilla/orbit/issues/50#issuecomment-8246774420) authorizes no launch, import or distribution.

## Verify and reproduce without running the game

Reference: [JaiGod/turbo-tots-kart `ff37e868703aeeabe82f4730c63a135b1cc0ca07`](https://github.com/JaiGod/turbo-tots-kart/commit/ff37e868703aeeabe82f4730c63a135b1cc0ca07), tree `14ae1aca2277949a64fb211d5fc81757dd6bd3a3`, Orbit review base `ce4a874efc73bb3e0f597b0ebe547355b49b1690`. The four paths below were independently matched to non-executable regular blobs in that untruncated tree, and their downloaded bytes matched all four Git blob IDs. The raw inputs remain in ignored `artifacts/kart-source-ce4a874e/pinned/`, not in this overlay or a kit package.

| Input | Bytes | Git blob ID |
| --- | ---: | --- |
| `LICENSE` | 1069 | `d4e9c03e3b1fca97770e98a901fbd3e3fd36e571` |
| `scripts/kart.gd` | 14199 | `849e9bba789628473d9b00f902e88630a9973668` |
| `scripts/main.gd` | 15374 | `719e7be2fc4faa16311c9b746a5ff024cbc25510` |
| `scripts/race.gd` | 21049 | `a2a29f3f1c5f72d3d01b7d1e54d5866e1a0c1f78` |

If separately cleared to reacquire these exact text inputs, use unauthenticated HTTPS without redirects at `https://api.github.com/repos/JaiGod/turbo-tots-kart/git/`: read `commits/<commit>` and `trees/<tree>?recursive=1` to check the mapping, then only `blobs/<blob-id>` for the four rows. Decode the response's base64 `content` as bytes without newline conversion. Verify `SHA-1(b"blob " + decimal_length + b"\0" + bytes)` and byte length, then place at the listed relative path. Do not fetch an archive, project, scene, other scripts, artwork, audio or runtime. The upstream MIT SHA-256 is `18809e2cf555ce62dcebce5df64335490d1d8b3d33f7781e94a1460fade65065`.

From Orbit's root, Python standard library and Node 26.13.1 only:

```sh
python platform/kart/verify-source.py artifacts/kart-source-ce4a874e/pinned
node entry/link.mjs
node --test platform/kart/room-input.test.mjs
```

For byte-level review, append `--output artifacts/kart-source-ce4a874e/overlay` to the first command (a new directory). The verifier applies [the diff](kart-controls.patch) at exact line locations without fuzz or line-ending conversion. It checks patch SHA-256 `131f5f41cfb5e895d89874ff7624ee3743f7538f1f39df761114732c238db6a3` and patched `scripts/race.gd` SHA-256 `0bf9343e995be5d6c7cc1590452e4019f713123e64bdc40fe15e2733dd7f7b85`. Output is two inert scripts and the unchanged MIT text, **not** a game tree. For a negative control, change a byte of `scripts/race.gd` in a separate copy of the four review inputs: verification must stop at `Git blob mismatch: scripts/race.gd` without writing an overlay. Do not alter the pinned inputs. The Room tests use the real first-party networkless host and participants, with receipt/clock behavior at the native port supplied by an inert test fixture. They do not execute GDScript or simulate a race.

[Observed before correction](https://github.com/brianzilla/orbit/issues/188#issuecomment-8247150904): four blobs and the MIT notice matched, mutated race bytes were refused before output, and four Room tests passed. The independent reviews found gaps in epoch retirement, fence retry and item delivery that those tests did not cover. These results do not apply to the corrected patch or added refusal cases; run the checks again on the reviewed candidate.

## Continuous two-seat Room check

[#189](https://github.com/brianzilla/orbit/issues/189) starts from the source-only [review base `1734a96f`](https://github.com/brianzilla/orbit/commit/1734a96f3cee53c7d28a4a9ac2465d2e81c74dca): the adapter and focused boundary cases existed, but there was no sustained two-seat handoff through the public Room. The [added test](handoff.test.mjs) leaves Room, the kart adapter, and the native overlay unchanged. The deterministic game-port fixture lives only in the private test, not in a package or export. It records incoming control frames, keeps signed steering counters, and spends a synthetic item charge on a tick. Those counters are not kart positions or physics.

From the repository root with Node 26.13.1, run `node entry/link.mjs` once in a clean checkout to resolve the first-party packages, then:

```sh
node --test platform/kart/handoff.test.mjs
```

The check uses one in-memory authoritative Room with real participant SDKs and no socket. It asserts six consecutive ticks, with rival/wing counters `(-1, 1)`, `(-0.5, 0.5)`, `(-0.5, 1.5)`, `(0.5, 1)`, `(0.5, 2)`, and `(0, 1.5)`. The wing seat keeps its authority and private choice throughout. Replaying the same item request before and after settlement yields one submission, one enqueue, one effect on the second tick and one private terminal receipt; neither the spectator, the wing holder nor the replacement sees the rival’s choice or receipt. A reordered frame returns `stale`, an unauthorized seat/generation returns `revoked`, and trying to spend the consumed decision with fresh authority returns `already_acted`. Both transfers increase the rival’s generation. A frame queued before revocation does not cross the vacant tick, and handback continues the same counters without resetting the Room or restoring the charge.

This uses no upstream files, game/editor execution, media, hosting or external network, and earns no gameplay credit. Game-native movement, item and race rules, the engine bridge, recovery, and all live acceptance and permission checks remain outside this test and unchanged.

## Game-owned seam

- With no adapter attached, the original `main.gd` still collects keyboard, gamepad and touch input, manages focus/pause and calls the same `race.step`. The overlay adds the opt-in hooks in `race.gd` and shares the existing item eligibility check; native `kart.gd`, physics, local items, saves and results stay in place.
- After `Race.setup` has produced the authoritative Quick Race grid and before its first step, trusted game code creates `scripts/room_input.gd` and calls `attach(race, slots, clock_bounds)`. `slots` maps configured opaque Room seat IDs to distinct **non-player grid indices**. Bind a fresh native port to one exact scope and race. `clock_bounds` supplies a `PackedInt64Array` enclosing the Room's current server time in milliseconds at native consumption, or an empty array when no reliable bound is available. There is no native wall-clock assumption. The controller must call `interrupt()` when the native authority channel is fenced; never reattach that port to a new race.
- Register `bindKartRoom({ projectId, buildId, openRace })` as a [public Room `GameBinding`](../../docs/room-v2.md#trusted-exchange). `openRace(scope, signal)` returns a trusted port to that configured native instance. `binding(memberId, seatId, generation, active)` returns a fence/claim boolean; `read(seatIdOrNull)` returns `{phase, chargeId, decisionId}`; `advance(tick, framesBySeat)` returns only after the native batch is consumed or discarded; `enqueueItem(order)` invokes native `enqueue_item(order)` once without waiting for a reply; `lookup(submissionId)` reads the native journal. The port must dispatch to one authoritative Godot thread, report transport loss as an error rather than a completed advance, and allow a fence or lookup while an item reply is missing. It uses an authenticated game-only path, with no participant credential, player-callable method dispatch or native secret in the client. No process carrier is started by this overlay.
- Participant `input` uses exactly `steer`, `throttle`, `brake` and `drift` in the declared ranges. Room checks holder, generation, connection epoch, issued tick and frame order. The harness passes epoch, generation and the 100 ms validity window to Godot; native checks these again when selecting input for the kart. A batch is taken by at most one existing race step or discarded by the next Godot process frame. A successful Room resume cannot cross an outstanding batch, and ambiguous delivery prevents further control. Without a fresh frame a held kart is neutral; a confirmed fence returns it to AI. An unavailable native revoke can retry the same exact fence, not the item submission. Human-controlled rivals skip AI start boosts/rubber-banding; magnet/finished autopilot stays native. The Room clock never drives Godot physics.
- Room `action` uses `{useItem: chargeId}` from the holder's current projection. A Quick Race pickup has one native charge and a new per-kart decision identity each time the roulette resolves. Enqueue only reserves the native submission; only the original, unpaused race step may commit it. The step rechecks owner, generation, charge and eligibility. A one-charge decrement confirms `applied`; while leased, the rival cannot also use the AI item path. An authorized Room host calls `reconcile(scope, submissionId)` to report an existing terminal outcome. Unknown delivery blocks only that seat's new irreversible actions and reassignment, not ticks or other seats; only lookup follows an ambiguous dispatch. A stale participant connection cannot submit a new action; the public reliable envelope carries generation, not a separate client epoch field.

The live-cut identifiers and native receipt journal are in memory. They cannot restore a race after a crash. This overlay does not adjudicate results, render participants, pair a lobby, lease items separately, start a game process or authorize a run.

[Connect Godot to the public room protocol](https://github.com/brianzilla/orbit/issues/85) remains a separate gate for [Wire the selected 3D game to a live controller swap](https://github.com/brianzilla/orbit/issues/86) and [Play the same 3D match across web and native clients](https://github.com/brianzilla/orbit/issues/87). Those trials need separate owner approval, the unchanged 4.3 baseline and a reviewed 4.8 migration. Retest the native clock and authority fence, standalone controls, simultaneous participants, handback, item lifecycle, race finish or DNF, and recovery in both clients. Verify package contents and notices before any distribution.
