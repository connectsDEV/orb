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

For byte-level review, append `--output artifacts/kart-source-ce4a874e/overlay` to the first command (a new directory). The verifier applies [the diff](kart-controls.patch) at exact line locations without fuzz or line-ending conversion. It checks patch SHA-256 `45f37b73314e6e6df33eabc3a9f217c694937e14f362279dd33dce676b3d31b0` and patched `scripts/race.gd` SHA-256 `739a319fb86f2b13533f215060860090f8e95026aa7f9aef1bc473675efdef52`. Output is two inert scripts and the unchanged MIT text, **not** a game tree. For a negative control, change a byte of `scripts/race.gd` in a separate copy of the four review inputs: verification must stop at `Git blob mismatch: scripts/race.gd` without writing an overlay. Do not alter the pinned inputs. The Room tests use the real first-party networkless host and participants, with receipt/clock behavior at the native port supplied by an inert test fixture. They do not execute GDScript or simulate a race.

## Game-owned seam

- With no adapter attached, the original `main.gd` still collects keyboard, gamepad and touch input, manages focus/pause and calls the same `race.step`. The overlay changes only the rival branch in `race.gd`; native `kart.gd`, physics, local items, saves and results stay in place.
- After `Race.setup` has produced the authoritative Quick Race grid and before its first step, trusted game code creates `scripts/room_input.gd` and calls `attach(race, slots, clock_bounds)`. `slots` maps configured opaque Room seat IDs to distinct **non-player grid indices**. Bind a fresh native port to one exact scope and race. `clock_bounds` supplies a `PackedInt64Array` enclosing the Room's current server time in milliseconds at native consumption, or an empty array when no reliable bound is available. There is no native wall-clock assumption. The controller must call `interrupt()` when the native authority channel is fenced; never reattach that port to a new race.
- Register `bindKartRoom({ projectId, buildId, openRace })` as a [public Room `GameBinding`](../../docs/room-v2.md#trusted-exchange). `openRace(scope, signal)` returns a trusted port to that configured native instance. Calls are ordered by scope: `binding(memberId, seatId, generation, active)` returns a fence/claim boolean; `read(seatIdOrNull)` returns `{phase, chargeId, decisionId}`; `stage(tick, framesBySeat)` returns a boolean; `useItem(order)` invokes `use_item(order)` without treating return as confirmation; `lookup(submissionId)` returns the native status. The port uses an authenticated game-only path, with no participant credential, player-callable method dispatch or native secret in the client. No process carrier is started by this overlay.
- Participant `input` uses exactly `steer`, `throttle`, `brake` and `drift` in the declared ranges. Room checks holder, generation, connection epoch, issued tick and frame order; the harness checks seat generation, drops old epochs/order and passes the 100 ms validity window through to the physics tick. The held kart receives neutral input without a fresh sample; revoking the binding discards the staged input and returns that same kart to the native AI. Human-controlled rivals skip AI start boosts/rubber-banding; magnet/finished autopilot remains native. The Room clock never drives Godot physics.
- Room `action` uses `{useItem: chargeId}` from the holder's current projection. A Quick Race pickup has one native charge and a new per-kart decision identity each time the roulette resolves. The reliable submission binds its native owner/generation and current charge; `_use_item` is unchanged and only a one-charge decrement confirms `applied`. While leased, the rival cannot also use the AI item path. The proposal is not a receipt: ask the authorized Room host to `reconcile(scope, submissionId)` to report an existing terminal native outcome. A missing result remains unknown, is never replayed, and keeps the Room seat draining until reconciled. A stale participant connection cannot submit an action; the public reliable envelope carries generation, not a separate client epoch field.

The live-cut identifiers and native receipt journal are in memory. They cannot restore a race after a crash. This overlay does not adjudicate results, render participants, pair a lobby, lease items separately, start a game process or authorize a run.

[Connect Godot to the public room protocol](https://github.com/brianzilla/orbit/issues/85) remains a separate gate for [Wire the selected 3D game to a live controller swap](https://github.com/brianzilla/orbit/issues/86) and [Play the same 3D match across web and native clients](https://github.com/brianzilla/orbit/issues/87). Those trials need separate owner approval, the unchanged 4.3 baseline and a reviewed 4.8 migration. Retest the native clock and authority fence, standalone controls, simultaneous participants, handback, item lifecycle, race finish or DNF, and recovery in both clients. Verify package contents and notices before any distribution.
