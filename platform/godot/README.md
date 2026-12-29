# Godot Room v2 and Beacon

Copy `addons/bagle_room/` into a **Godot 4 Standard** project and add a `BagleRoomClient` node. Listen for its phase, projection, offer, reply and failure signals. Call `open_room` with a WSS endpoint, participant credential, exact room scope and game selection; then call `join` with a single-use admission or `resume` with the existing membership. Observe the projection, accept a seat offer, and use `action`, `input_frame`, or `revoke`. A false return means the command was **not sent** (including while a poll is in flight). Only a terminal receipt confirms an effect. `retry_action` queries a known key for the same live seat authority; it never resends an unknown action. Focus or visibility loss clears the view and requires an explicit reconnect.

## Connect an authoritative engine

Use **Node 26.13.1+** with built-in SQLite and WebSocket support. Run the sidecar and operator-pinned headless Godot executable together in the isolated game deployment, with private stdio, writable local SQLite journals, and no signing keys. `startEngine` opens ordered JSON lines; `connectSidecar` opens outbound WSS using the exact assignment. The service never calls the game deployment's localhost. Mount `openAuthorityBroker().accept` on a trusted TLS WebSocket server's game-only upgrade. Pass the public host's `reconcile(scope, submissionId)` as its `reconcile` callback; it queues a durable lookup behind the proposed action. Pass `broker.exchange` through the game's public `GameBinding` at the assigned scope. Call `confirmCheckpoint` only after the Room Host's own `checkpoint` has persisted. For the Node player carrier, mount `createPlayerGateway().accept` on a separate WSS route; gate it with `broker.ready` and call `gateway.interrupt()` on authority loss. Use a certificate trusted by each target and keep participant credentials and authority grants out of URLs, engine arguments and logs.

Issue the grant and accept its connection on the same broker handle. After a clean loss issue a fresh grant; after an unclean broker exit a trusted operator opens a new handle against the original broker journal and calls `recoverOwner(previousEpoch)`. It atomically fences that epoch and issues the replacement grant, or marks an authority without a confirmed cut interrupted. Wait for the replacement session, run `RoomHost.restore` against the last confirmed game cut, then call `confirmRecovery` and let participants resnapshot. Old handles cannot freeze or interrupt the successor. Reconcile unknowns by lookup; never resend an irreversible submission or release rewards on interruption.

The local Beacon compositor uses `withSession` to serialize each synchronous game-journal write with broker takeover. The native Beacon factory requires that commit guard; a successful WSS write or a last-seen epoch is not a substitute. A split deployment must qualify an equivalent durable commit fence before running irreversible work.

## Fixture and evidence

The original Beacon rules and [exact transcript](../../docs/beacon-v2.json) remain unchanged. Integration files are confined here: `addons/` carries the public room client, `beacon/player.gd` renders only recipient projections, `beacon/authority.gd` computes the original turn rules, and `beacon/native.mjs` journals the simulation. The lane, decisions, cutoff, and win conditions remain game-specific; no imported art or game-specific privilege is required to reuse the add-on.

The default Node replay uses in-memory sockets. `beacon/wss.test.mjs` is a separate opt-in, authorized Node-only loopback trial with ephemeral TLS trust and single-use participant credentials. It exercises the game and room upgrades, not an exported Godot client, browser focus or deployed isolation.

Offline only:

```sh
node --test platform/godot/authority.test.mjs platform/godot/beacon/native.test.mjs platform/godot/beacon/replay-sidecar.test.mjs
```

The headless reference uses **Godot 4.8 Standard**. In an authorized, isolated copy, run `godot --headless --editor --path platform/godot --import --quit`, `godot --headless --path platform/godot --script res://beacon/strict_json_test.gd`, then `node platform/godot/beacon/replay-sidecar.mjs <absolute-godot-console-binary>` (headless simulation plus local fixture peers).

The two source presets require matching templates: Windows desktop x86_64 and single-threaded Web over HTTPS on a WebGL 2 browser. Desktop and Web exports each still need the unchanged transcript with a browser peer, hidden-tab/focus-loss and stale-controller checks, visible state/effect comparison and the verified TLS carrier. Pin the exact revision, binaries/templates and parameters, endpoints, consent, limits, stop/unknown handling, teardown, rights and evidence rules before any such operation.
