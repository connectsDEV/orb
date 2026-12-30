# Beacon room conformance example

Beacon is an original, offline fixture for the public `@bagle/room` client and `@bagle/room/node` loopback host. It is not a hosted service, playtest, or game-engine qualification. Use the repository's pinned `docs/beacon-v2.json` as input; the package does not carry a second transcript.

Node hosts can import `beacon`, `beaconBuild`, `beaconDefinition`, `createBeaconGame` and `openBeaconGameStore` from `@bagle/room/beacon` without importing room internals. The [lobby example](../../lobby/demo.mjs) shows the original game running behind a ready check and a delayed spectator surface.

## Bind your own networked entities

`@bagle/room` **0.1.0** on Node **26.13.1 or later** exposes `@bagle/room/entities` with JS and TypeScript declarations. It uses existing `bagle/room/v2` projections; Beacon does not need to change. Here is the creator-side change for a switchyard whose game already stores its wagons in `Map<string, Wagon>` and decides which track changes are legal:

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
