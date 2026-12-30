# Beacon room conformance example

Beacon is an original, offline fixture for the public `@bagle/room` client and `@bagle/room/node` loopback host. It is not a hosted service, playtest, or game-engine qualification. Use the repository's pinned `docs/beacon-v2.json` as input; the package does not carry a second transcript.

Node hosts can import `beacon`, `beaconBuild`, `beaconDefinition`, `createBeaconGame` and `openBeaconGameStore` from `@bagle/room/beacon` without importing room internals. The [lobby example](../../lobby/demo.mjs) shows the original game running behind a ready check and a delayed spectator surface.

## Bind your own networked entities

`@bagle/room` **0.2.0** on Node **26.13.1 or later** exposes `@bagle/room/entities` with JS and TypeScript declarations. It uses existing `bagle/room/v2` projections; Beacon does not need to change. Here is the creator-side change for a switchyard whose game already stores its wagons in `Map<string, Wagon>` and decides which track changes are legal:

```diff
+import { createEntityBinding } from '@bagle/room/entities';
+
+const entities = createEntityBinding({
+  controllerOf: wagon => wagon.controller,
+  publicState: wagon => ({ track: wagon.track }),
+  privateState: wagon => ({ routingCode: wagon.routingCode }),
+});

 // In the game's `project` exchange, after checking the current seat and member:
-const view = { public: { entities: listWagonTracks(wagons) }, private: null };
+const view = entities.project(wagons, viewer);
 return { ...view, choices, deadlineMs, decisionId };

 // When applying a move, after checking the current seat and member:
-const wagon = wagons.get(choice.entityId);
+const wagon = entities.controlled(wagons, choice.entityId, authority);
 if (!wagon || !legalTrack(wagon, choice.track)) return 'rejected';
 wagon.track = choice.track;
```

Use `entities.controlled` when offering choices as well as at the point of application. For `viewer`, use the game's verified `project` authority, or `null` for a spectator. For `authority`, use the duly verified authority on the proposed action, not an authority sent inside the player's choice. Keep maps and grants scoped to one Room. The game assigns `wagon.controller` as `{ seatId, generation }` or `null`; a seat claim, including a new generation of the same seat, does not assign a wagon. Spawn with `wagons.set(stableId, wagon)`, update the game state, transfer by changing `wagon.controller`, and despawn with `wagons.delete(stableId)`. Use a new ID for a new object rather than recycling a deleted object's ID.

Set `schemas.public` to the game-specific `{ entities: [{ id, state }] }` schema and `schemas.private` to the same shape with the private state schema. No private collection is sent if none of the visible entities belong to that viewer. Only pass entities safe to show to that recipient, and return only safe fields from `publicState`. At the client, replace both collections on join, resume, snapshot, and projection pushes rather than appending:

```js
const visible = new Map(projection.public.entities.map(({ id, state }) => [id, state]));
const mine = new Map((projection.private?.entities ?? []).map(({ id, state }) => [id, state]));
```

The [switchyard scenario](../entities.test.mjs) uses real Room client calls over loopback. It asserts that an authorized switch settles `applied`, an out-of-range switch gets `illegal_choice`, and a proposal queued before transfer settles `rejected` if the game no longer grants control when it is applied. It also checks private projection removal, a disconnect/resume after despawn, and a late join with both IDs present once:

```sh
node --test platform/room/entities.test.mjs
tsc --noEmit --strict --module nodenext platform/room/entities-consumer.mts
```

Those are local checks with no new runtime dependencies or paid services; the second command uses an existing TypeScript compiler. Creator changes are the binding, the game-specific projection schemas, the checks when offering and applying choices, and replacing the client view. The helper does not run a simulation, persist game state, provide network interpolation, or erase data a former controller already saw; it controls future projections from the game.

## Smooth remote motion without moving game authority

The private **`@bagle/room` 0.2.0** source package adds `@bagle/room/motion` (JavaScript and TypeScript declarations). It uses `bagle/room/v2` as-is. The host and loopback checks use **Node 26.13.1 or later**. The track is browser-safe and renderer-independent; this is not a paired Three.js package qualification.

For an existing courier game, leave physics and the pickup rule in the game. Add a game-owned counter to its public position schema and increment it at each teleport and controller change, not just when the viewer receives a projection:

```diff
 // Game-owned state and projection
-const drone = { position: spawn, controller: null };
+const drone = { position: spawn, controller: null, motionSegment: 0 };
-schemas.public = object({ drone: positionSchema, crates: integer });
+schemas.public = object({ drone: object({ segment: integer, state: positionSchema }), crates: integer });
-publicState.drone = drone.position;
+publicState.drone = { segment: drone.motionSegment, state: drone.position };

 function teleport(destination) {
   drone.position = destination;
+  drone.motionSegment++;
 }
 function changeController(next) {
   drone.controller = next;
+  drone.motionSegment++;
 }

 // Client module and mesh setup:
+import { createDroneView, sendSteering, sendPickup } from './motion-consumer.mjs';
+const view = createDroneView(mesh);
+
+// After join or resume:
-mesh.position.set(projection.public.drone.x, 0, projection.public.drone.z);
+view.receive(reply, projection.public);
+
+// Repeat view.receive(delivery, delivery.result.value.public) for each projection
+// push, or view.receive(reply, reply.result.public) for a fresh snapshot.
+// Call view.render() each animation frame; dispose the view with the mesh.
+
+// At your input send cadence, using the held grant and a recent reply's epoch/tick:
+await sendSteering(peer, grant, anchor, nextFrame++, { x: steerX, z: steerZ });
+
+// Only on the distinct pickup gesture, using the current decision revision:
+await sendPickup(peer, grant, projection.revision, pickupKey, { itemId: 'crate' });
```

[`motion-consumer.mts`](../motion-consumer.mts) shows the exact client functions. Use one track per visible entity within a Room membership. Bind it to that member's projection replies or pushes; never mix metadata from different members. Give a respawned object a new stable ID and dispose its predecessor's track when it disappears from the projection. A resumed membership can keep its track: the higher carrier epoch clears interpolation history, just as a changed game segment does. Use a new track when joining a different membership. Render in server time with a small presentation delay, not frame numbers or the local wall clock directly. The sample client anchors that delay to local receipt time.

Set a game-specific `schemas.input` and `maxInputAgeMs`. Only send continuous state in `input`: increment `frame` for each sample, start a new counter on a new carrier, and use a fresh server-issued `sampleTick`. Pace sends rather than queuing them on every render. The Room keeps the newest accepted sample for the live grant and epoch until it expires or is replaced; the game applies it through `advance` and still validates it at consumption. Keep pickup under `schemas.choice`, `submit`, `advance`, and `lookup`; the game checks reach and availability and records the effect before acknowledging it. Retry the same pickup request with its original key, revision and choice. An exact retry receives the same receipt, not a second effect; conflicting reuse of a key is refused.

The [courier scenario](../motion.test.mjs) uses the public package interfaces and real Node loopback. It checks that a newer steering sample moves the drone, a delayed sample gets `stale`, a pickup flag in steering gets `illegal_choice`, and one discrete pickup settles `applied`. Resent pickup requests cannot collect it again. It delivers real public projections late or skips them and checks convergence against a fresh snapshot, including a missed teleport frame, a seat handoff, and reconnect. Run from the repository root:

```sh
node --test platform/room/motion.test.mjs
tsc --noEmit --strict --module nodenext platform/room/motion-consumer.mts
```

To check the packed interface, follow the offline unpack steps below up through `tar`, then run:

```powershell
Copy-Item platform/room/motion.test.mjs,platform/room/motion-consumer.mts $work
node --test "$work/motion.test.mjs"
tsc --noEmit --strict --module nodenext "$work/motion-consumer.mts"
```

Manual changes are the public position schema and discontinuity counter, routing steering to `input` and pickup to `action`, and wiring projection receipt and drawing to the view. There are no new runtime dependencies or service costs. The track holds only the last two distinct snapshot times, ignores old deliveries, and clamps to the latest confirmed state when updates stop. It does not extrapolate, predict, roll back, or replace collision or physics rules. The game owns the validity and persistence of the pickup. Local setup time depends on whether Node and a TypeScript compiler are already available; the checks do not install either.

## Map keyboard, touch and gamepad in a browser game

The private **`@bagle/room` 0.2.0** source package exposes browser-safe `@bagle/room/input` with JavaScript and TypeScript declarations. The Room loopback host uses **Node 26.13.1 or later**. The exercise targets an existing Chromium browser with Pointer Events, the Gamepad API and import maps; record the exact browser version and test modes used, rather than assuming mobile or controller coverage.

For the courier from the motion example, replace the game's previous keyboard-only reader. In the existing page give the game surface `tabindex="0"`, put the five dedicated on-screen buttons inside it, and set `touch-action: none` on those buttons. Keep left/right and up/down as the game's `x` and `z`, and change the input schema to bounded numbers if it used integers:

```diff
+import { mountInput } from '@bagle/room/input';
 import { sendSteering, sendPickup } from './motion-consumer.mjs';

-const controls = mountKeyboard(surface);
+const controls = mountInput(surface, { touch: { left, right, up, down, interact } });

 // Once per send interval, with the current server anchor and projection:
-const { x, z, pickupPressed } = controls.read();
+const { x, z, interactions } = controls.sample();
 await sendSteering(peer, grant, anchor, nextFrame++, { x, z });
-if (pickupPressed) await sendPickup(peer, grant, projection.revision, crypto.randomUUID(), { itemId: 'crate' });
+for (let edge = 0; edge < interactions; edge++) {
+  await sendPickup(peer, grant, projection.revision, crypto.randomUUID(), { itemId: 'crate' });
+}

 // When tearing down the scene:
-controls.stop();
+controls.dispose();
```

Use `schemas.input: object({ x: axis, z: axis })` with `axis = { type: 'number', minimum: -1, maximum: 1 }`. Continue validating the vector magnitude, live seat and movement rules in the game (allow floating-point roundoff in the magnitude). Send a neutral steering sample on release if possible; the old sample still expires if the page stops sending. On remount, create a new input mapping, but reset the frame number only on a new carrier. Interaction remains a game-owned, revision-bound action: give separate presses separate keys and, if retrying a request, reuse its exact payload and key. Do not charge for a movement sample or use the client edge as proof of authority.

The mapping reads WASD or arrows plus Space, the on-screen pointer buttons, and standard gamepad slot 0 (left stick and bottom face button). Opposite digital directions cancel; simultaneous sources combine and the movement vector is capped at length one. The stick has a radial dead zone of 0.2. Space, the on-screen Collect button and the gamepad button are one logical interaction: overlapping holds do not produce another press, while separate taps between polls are counted individually. Leaving the game, hiding the document, or losing window focus drops movement and unconsumed presses. An already-held key cannot resume via key repeat; the gamepad must be observed neutral before it can resume. The mapping polls rather than installing a render loop, so a gamepad tap entirely between polls is not observable. Disposing removes listeners, releases pointer capture and makes future samples neutral. This is local device mapping, not physics, hardware qualification or reliable settlement.

### Run the public consumer checks

From the repository root, use the Node and TypeScript tools already available:

```sh
node --test platform/room/input.test.mjs platform/room/input-browser.test.mjs
tsc --noEmit --strict --module nodenext platform/room/input-consumer.mts
node platform/room/input-browser-host.mjs
```

To exercise the packed package instead, use the offline unpack steps below through `tar`, then:

```powershell
Copy-Item platform/room/input.test.mjs,platform/room/input-consumer.mts,platform/room/input-browser.test.mjs,platform/room/input-browser-host.mjs,platform/room/input-browser.mjs,platform/room/input-browser.html $work
node --test "$work/input.test.mjs" "$work/input-browser.test.mjs"
tsc --noEmit --strict --module nodenext "$work/input-consumer.mts"
node "$work/input-browser-host.mjs"
```

Open the printed `http://127.0.0.1:…/` URL in the existing browser. The page resumes a private in-memory Room and shows authoritative courier position, crate count, interaction attempts and the most recent outcome. It does not contact an external service. Stop the host with Ctrl+C.

1. **Physical keyboard:** focus the game border. Hold Right, then Right+Up: the movement readout should show `(1, 0)`, then approximately `(0.71, -0.71)` with length `1.000`. Release all keys: the vector should return to zero and the Room position should stop changing. Hold Space until `applied`: attempts and crates should both be `1` throughout the hold. Release and press again: attempts become `2`, the Room replies `refused: already_acted`, and crates stays at `1`.
2. **Touch:** reload for a fresh crate. Use a physical touchscreen if available; otherwise enable Chromium DevTools' device/touch emulation. Hold the on-screen Right control, then Collect for longer than a repeat interval. Check movement, release, and one attempt plus one applied crate. Release and tap Collect to see the same refusal. `Last on-screen pointer` must say `touch` for either touchscreen or emulated touch; a normal desktop click is `mouse` and is not a touch result. Record which one was used.
3. **Emulated gamepad:** reload, enable **Use emulated controller**, and leave all three toggles released for a poll. Click **Hold stick right**, then **Hold stick up**, to observe the same cardinal and diagonal lengths. Toggle each off to stop. Toggle **Hold bottom button** on and keep it on: expect one attempt and an applied crate. Toggle off, wait for a poll, then back on: expect the refusal and no second crate. This exercises real browser polling with a supplied state, not the native hardware connection. If testing physical hardware separately, leave emulation off, focus the game, let Chromium expose a standard-mapped pad in slot 0 and observe neutral before using the left stick and bottom button. Record the controller model separately.
4. **Focus and teardown:** while moving away from a board edge, click **Focus outside game** or switch tabs. Verify neutral input and settled position. Return focus with the emulated stick or button still held: movement and attempts must not resume until all emulated controls return to neutral and are pressed again. Return to the game and verify a fresh keyboard press moves, not a held key's repeat. Click **Unmount controls**, focus the retained game surface, then try keyboard, on-screen controls and gamepad again. The mode stays `unmounted`, movement remains zero, and neither position nor attempts changes. Reload for a new mount.

Manual changes are the public import, focusable surface and pointer controls, numeric movement schema, separate discrete action, and disposal. The check has no new runtime dependency, installation, paid service or wallet step. Record elapsed time from unpack to first move and the manual steps taken alongside the positive/refusal results. The courier is a playable local exercise of the packed helper, not independent game adoption or proof of physical device compatibility.

## Run from the repository root

Use Node 26.13.1 or later:

```sh
node --test platform/room/beacon/clean.test.mjs platform/room/beacon/recovery.test.mjs platform/room/beacon/replay.test.mjs
node platform/room/beacon/replay.mjs docs/beacon-v2.json > node-result.json
node platform/room/beacon/browser-host.mjs docs/beacon-v2.json browser-result.json
```

Open the printed loopback URL and click **Run pinned transcript**. Dee is a spectator using the same client and local carrier. The page checks its rendered lane, controllers, turn, and winner through the main run and all seven independent variants, then returns to the main finish. It shows only public projections, case labels, totals, and generic failure messages.

The second browser argument is optional. It names a **new host-side file**, never a download URL. The full comparison report contains private synthetic intents and effect attribution; keep it in a host-only directory. The driver uses exclusive creation and requests `0600` permissions on POSIX. On Windows, use a directory with an owner-only ACL. Existing files are not overwritten. Without a path no report file is written. Detailed failure diagnostics stay in the launching terminal. Stop the local browser driver with Ctrl+C when finished.

## Use the independent .NET game harness

With the repository's .NET 11 toolchain and the local conformance assembly built at `platform/room/dotnet/bin/Debug/net11.0/Beacon.Conformance.dll`:

```sh
node platform/room/dotnet/replay.mjs docs/beacon-v2.json platform/room/dotnet/bin/Debug/net11.0/Beacon.Conformance.dll > dotnet-result.json
node platform/room/dotnet/replay.mjs docs/beacon-v2.json platform/room/dotnet/bin/Debug/net11.0/Beacon.Conformance.dll --browser native-browser-result.json
node platform/room/beacon/compare.mjs docs/beacon-v2.json node-result.json browser-result.json dotnet-result.json native-browser-result.json
```

The browser flag reuses Dee's spectator surface with the .NET game harness behind the public room host. The comparator checks observed rows, ordered effects, and variants; it does not require matching random IDs or clock jitter.

## Exercise the packed JS and TS consumers without installing dependencies

PowerShell, from the repository root:

```powershell
$env:BEACON_PIN = (Resolve-Path docs/beacon-v2.json).Path
$work = Join-Path ([IO.Path]::GetTempPath()) ('beacon-' + [guid]::NewGuid())
$pkg = Join-Path $work 'node_modules/@bagle/room'
New-Item -ItemType Directory -Force $pkg | Out-Null
$archive = (npm pack ./platform/room --offline --ignore-scripts --pack-destination $work --json | ConvertFrom-Json).filename
tar -xf (Join-Path $work $archive) -C $pkg --strip-components 1
Copy-Item "$pkg/beacon/clean.test.mjs","$pkg/beacon/clean-consumer.mts" $work
node --test "$work/clean.test.mjs" "$pkg/beacon/recovery.test.mjs" "$pkg/beacon/replay.test.mjs"
```

If a TypeScript compiler is already available, check the clean typed client with `tsc --noEmit --strict --module nodenext "$work/clean-consumer.mts"`. The clean station game exercises its own state and directed event without importing Beacon game code.
