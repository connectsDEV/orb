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
node --test platform/kart/room-input.test.mjs platform/kart/handoff.test.mjs platform/kart/engine.test.mjs
```

For byte-level review, append `--output artifacts/kart-source-ce4a874e/overlay` to the first command (a new directory). The verifier applies [the diff](kart-controls.patch) at exact line locations without fuzz or line-ending conversion. It checks patch SHA-256 `21c8e6107e7d8610b94647462f6f03cbe7534bb4b1d949c54a8ccf0d40bd7c73` and patched `scripts/race.gd` SHA-256 `2780fef6358420bc093ef1c3e8c74d31257c4cf91f6a8ff504caa52f70e23629`. Output is three inert scripts and the unchanged MIT text, **not** a game tree. For a negative control, change a byte of `scripts/race.gd` in a separate copy of the four review inputs: verification must stop at `Git blob mismatch: scripts/race.gd` without writing an overlay. Do not alter the pinned inputs. The Room tests use the real first-party networkless host and participants, with receipt/clock behavior at the native port supplied by a test fixture. They do not execute GDScript or simulate a race.

[Observed before correction](https://github.com/brianzilla/orbit/issues/188#issuecomment-8247150904): four blobs and the MIT notice matched, mutated race bytes were refused before output, and four Room tests passed. The independent reviews found gaps in epoch retirement, fence retry and item delivery that those tests did not cover. These results do not apply to the corrected patch or added refusal cases; run the checks again on the reviewed candidate.

## Continuous two-seat Room check

[Exercise kart handoff through the public Room without an engine](https://github.com/brianzilla/orbit/issues/189) starts from the source-only [review base `1734a96f`](https://github.com/brianzilla/orbit/commit/1734a96f3cee53c7d28a4a9ac2465d2e81c74dca). The kart game harness had focused boundary checks but no sustained two-seat handoff through the public Room. The [added test](handoff.test.mjs) leaves Room, the game harness and the native overlay unchanged. Its private game-port fixture records control frames, totals steering inputs and spends a synthetic item charge on a tick. Those totals are not kart positions or physics.

From the repository root with Node 26.13.1, run `node entry/link.mjs` once in a clean checkout to resolve the first-party packages, then:

```sh
node --test platform/kart/handoff.test.mjs
```

The check uses one in-memory authoritative Room with real participant SDKs and no socket. It asserts six consecutive ticks, with rival/wing counters `(-1, 1)`, `(-0.5, 0.5)`, `(-0.5, 1.5)`, `(0.5, 1)`, `(0.5, 2)`, and `(0, 1.5)`. The wing seat keeps its authority and private choice throughout. Replaying the same item request before and after settlement yields one submission, one enqueue, one effect on the second tick and one private terminal receipt; neither the spectator, the wing holder nor the replacement sees the rival’s choice or receipt. A reordered frame returns `stale`, an unauthorized seat/generation returns `revoked`, and trying to spend the consumed decision with fresh authority returns `already_acted`. Both transfers increase the rival’s generation. A frame queued before revocation does not cross the vacant tick, and handback continues the same counters without resetting the Room or restoring the charge.

This uses no upstream files, game/editor execution, media, hosting or external network, and earns no gameplay credit. Game-native movement, item and race rules, the engine bridge, recovery, and all live acceptance and permission checks remain outside this test and unchanged.

## Private Quick Race integration

Use `gameId: "turbo-tots-kart"` and `definitionVersion: "kart-input/2"` on both ends. Keep the original game separate: without `room_input` attached, `main.gd` still gathers keyboard, gamepad and touch controls, drives its own `Race.step`, and owns local results and saves. For the multiplayer authority, use a separately reviewed 4.8 copy with the three verified scripts and the [private add-on](../godot/README.md#install-or-remove-the-private-client). The server uses the add-on's JSON decoder. Do not expose the private pipe or include the server in player exports.

1. The trusted supervisor binds one approved executable and game tree to one fresh Room scope and authority epoch. Use the [outbound sidecar](../godot/README.md#connect-an-authoritative-engine) and an exclusive `startEngine` pipe with `--headless --no-header --path <approved-root> --script res://scripts/room_authority.gd`. Use separate stderr, private app data and no inherited credentials. Only the approved controller may write to stdin; one compact JSON object plus LF, at most 8192 bytes. Never pass player text to the pipe.
2. `bindKartRoom({ projectId, buildId, openRace })` supplies the [Room game definition](../../docs/room-v2.md#trusted-exchange). Use the assigned broker for the host exchange. Inside the game deployment `await openKartEngine({ scope, profile, epoch, seed, pipe, signal, broker, reconcile })` creates the game end; pass its `engine` to `connectSidecar` with the same assignment. `scope`, `profile` and `epoch` come from that assignment, not a client. Use the same local broker instance, a positive 31-bit seed and a dedicated process. Abort the signal on loss of operator authority. Require the one-use server grant, initial Room checkpoint and matching epoch before play.
3. The driver configures track 0 with four original drivers in grid order. Seat `host` steers slot 0, `guest` steers slot 1, and `tactics` controls slot 1's item only. The server has no local player. After enrolling the intended controllers, the supervisor calls `start()` once. Native physics then runs independently of browser visibility. Unoccupied driving seats use the original AI. Pause, menu, save and projected finish signals are not part of this server path.
4. Use the same machine's Unix millisecond clock for Room and engine. Native consumption rejects motion outside its 100 ms window, including clock uncertainty. A clock discontinuity interrupts the run. `metrics()` reports nearest-rank p50/p95 of conservative age bounds at actual driving samples, not receipt time; no samples gives null. Fresh repeated samples count per application. Compare each driver's received, taken and applied counts before crediting movement. Min/max ages include refused samples, and missing counts neutral steps with no sample. Collisions can move an unsteered kart. Byte totals are compact JSON plus LF equivalents on the private pipe since start, excluding metrics. They do not measure WSS bandwidth or prove reliable-action delivery.

The dedicated headless process sleeps 2 ms between idle frames rather than Godot's default 6.9 ms. This reduces waiting between pipe commands at the cost of more CPU time. The physics rate and motion expiry are unchanged.

`metrics().timing.paired` records each original driver's first 90 eligible steering steps, including neutral steps. Compare `applied / delivered` for freshness and `(eligible - applied) / eligible` for neutral input. A repeated live frame can count on more than one step. The native `gate` measures the wait from dispatch until that driver's physics check; `mailbox` measures waiting for the native main loop, and `physics` measures the wait for a complete step. These are overlapping monotonic intervals in microseconds; do not add them or subtract clocks across processes. `skippedEmpty` counts logical ticks after start that needed no native motion or item settlement. The Room clock, checkpoints and independent native physics continue.

### Authority and results

- Send `steer`, `throttle`, `brake` and `drift` as latest-state input. The game harness drops tactical-seat motion before the native step. A held kart without fresh input is neutral; a confirmed revoke restores AI. Human-driven rivals skip AI rubber-banding and random start boosts. Magnet and finish autopilot stay native.
- Use a private offered `{useItem: chargeId}` action, never a repeat key or motion flag. Only the tactical seat sees the assisted kart's `{useItem}` and `{holdItem}` choices. Its cutoff is fixed at pickup using the native AI delay. Neither handback nor a new controller extends it. Hold closes the decision without consumption. Only a new box contact can replace held or expired stock. With no tactical controller the assisted kart cannot auto-use its item.
- Enqueue is not a receipt. Pass the Room host’s `reconcile` callback to `openKartEngine`, not to the broker for this game. The game requests one lookup by original submission ID after the next completed physics step. An applied use needs a real one-charge decrement. An applied hold acknowledges only the hold. If a lookup fails, keep the reservation and reconcile the original ID; never retry the action.
- Keep the creator client private. End normal play through `await race.closeRoom(creator)` on the handle returned by `openKartEngine`, never a separate raw close. This withdraws choices, halts physics and waits for the original-ID lookups before asking Room to close. The `reconcile` callback must return the Room receipt. An unresolved result or lost authority interrupts the race; neither is an orderly close. Call `race.engine.close()` after successful closure and wait for confirmed exit. Never replay an uncertain effect.
- This memory-only race cannot recover physics after a crash. Sidecar authentication permanently seals this room to one live authority process. Early driving input is discarded until `start()`. On loss stop admission and interrupt clients immediately; `draining` is not confirmed shutdown. Wait for `pipe.exited` and terminal interruption before closing the broker. Missing exit confirmation or a lost operator leaves the room fenced, never eligible for another grant. Never replay a race, release rewards or pay a decision from interrupted state.
- Public standings identify original grid slots, lap, integer millimetre coordinates, place and actual finish milliseconds. The local three-second finish timer and projected times are not used. Close when everyone finishes or 30 race seconds after the first finish. Count crossings up to and including that cut, in grid order for the same step. Unfinished entrants are DNF with null place and time. Never use this result to update local records.

[Godot Beacon qualification](https://github.com/brianzilla/orbit/issues/85) is not [kart gameplay](https://github.com/brianzilla/orbit/issues/86) or a [cross-target match](https://github.com/brianzilla/orbit/issues/87). Those trials need separate approval, the unchanged 4.3 baseline and a reviewed 4.8 migration. Verify clocks, authority loss, handoff, ordinary standalone play, actual race positions and results, native item consumption, command losses and duplicates, transport bandwidth and notices on those exact inputs.
