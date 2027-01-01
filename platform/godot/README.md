# Godot Room v2 and Beacon

## Rehearse a moving room with three local participants

`motion/rehearsal.mjs` is a private operator exercise, not part of the add-on. Unlike the two Beacon pairings it requires **one** room, three simultaneous clients and one terminal result. A scripted JS driver takes one step, loses its seat and tries another input. Windows takes the next step, disconnects and returns as a spectator after revocation. Web finishes. The clients report explicit snapshots, not interpolated guesses. A controlled clock advances 10 ms per step; this is not a latency, physical input, game or remote hosting qualification.

- Stage a fresh Godot 4.8 Standard project with this directory’s `project.godot`, `export_presets.cfg`, both add-on scripts and `motion/participant.{gd,tscn}` only. In those two configuration files replace `beacon/player` with `motion/participant`. Import headlessly and run `godot --headless --path <stage> --export-pack "Beacon Web" <absolute-output>/index.pck`. Use the matching single-thread Web runtime and a separate Windows process, not a second tab impersonating Windows.
- Call `rehearseMotion({ transport, assets, launch, signal })` under a bounded operator. Supply the same temporary loopback TLS and `WebSocketServer` as Beacon. Map `motion/index.html`, `motion/boot.js`, `index.pck`, `index.js`, `index.wasm` and both audio worklet scripts by basename under `/` using `pairedPlayerAssets` types. Never serve invitations as assets.
- `launch({ origin, desktop, web })` receives private single-use invitations. Give only `JSON.stringify(desktop)` to the native process via `BAGLE_INVITE`, with the temporary public CA override below. Enter only the Web JSON in the password field at `/index.html` on that origin. Protect the operator’s pipes; never log invitations or pass them on the command line.
- Return `expect(name, row)` to wait for an exact report from that participant (`MOTION ` JSON lines on native stdout or `#trace` lines on Web), `resume()` to write the six ASCII bytes `resume` to native stdin once, and `close()` to confirm both exits. Reject client errors, unexpected exits, missing checkpoints and timeouts. Abort the signal on failure, clean up partial launches and remove the disposable profiles, CA, key and runtime copies. Retain only reviewed digests and non-sensitive results.

## Install or remove the private client

`@bagle/godot` 0.1.0 targets Godot 4.8 Standard. The archive is a source bundle, not an editor plugin or a Node runtime dependency. Windows x64 and single-threaded Web are export targets; paired play is not yet qualified.

From the Orbit root, run `npm pack ./platform/godot --offline --ignore-scripts` to create `bagle-godot-0.1.0.tgz`. Extract the reviewed archive into an empty directory with `tar -xzf bagle-godot-0.1.0.tgz`. Keep the extracted `package/` outside your game.

- **Existing project:** close the editor. Copy only `package/addons/bagle_room/` to `res://addons/bagle_room/`, preserving both scripts and the directory name. If that directory already exists, stop and review the existing version rather than merging files. Reopen the project to register the node.
- **Sample:** use `package/project.godot` as a separate project. Its main scene, `beacon/player.tscn`, needs an approved Beacon room, WSS endpoint, participant credential, project/build/room IDs and first-join admission. It does not start a server. Never copy the sample project settings over your own.
- **Removal:** disconnect, remove the client nodes and any references to the class, scripts and signals, then close the editor and remove only `addons/bagle_room/` from your project. Reopen to refresh the class cache. Removing the client does not revoke a server seat; withdraw active authority first.

## Use the client

Add a `BagleRoomClient` node. Listen for its phase, projection, offer, reply and failure signals. Call `open_room` with a WSS endpoint, participant credential, exact room scope and game selection; then call `join` with a single-use admission or `resume` with the existing membership. Observe the projection, accept a seat offer, and use `action`, `input_frame`, or `revoke`. A false return means the command was **not sent** (including while a poll is in flight). Only a terminal receipt confirms an effect. `retry_action` queries a known key for the same live seat authority; it never resends an unknown action. Focus or visibility loss clears the view and requires an explicit reconnect.

## Connect an authoritative engine

The remaining instructions and relative links refer to the private Orbit source checkout, not the client archive. The archive excludes the authority, sidecar, export presets and test harness.

Use **Node 26.13.1+** with built-in SQLite and WebSocket support. Run the sidecar and operator-pinned headless Godot executable together in the isolated game deployment, with private stdio, writable local SQLite journals, and no signing keys. `startEngine` opens ordered JSON lines; `connectSidecar` opens outbound WSS using the exact assignment. The service never calls the game deployment's localhost. Mount `openAuthorityBroker().accept` on a trusted TLS WebSocket server's game-only upgrade. Pass the public host's `reconcile(scope, submissionId)` as its `reconcile` callback; it queues a durable lookup behind the proposed action. Pass `broker.exchange` through the game's public `GameBinding` at the assigned scope. Call `confirmCheckpoint` only after the Room Host's own `checkpoint` has persisted. For the Node player carrier, wait for `broker.ready`, then mount `broker.playerGateway({ url, authorize }).accept` on a separate WSS route. `url` is the trusted Room loopback origin. The broker binds each gateway to the confirmed session and closes active players and spectators with code 4000 on authority loss. Destroy unused invitations and create a new gateway with fresh invitations after any authorized recovery. Use a certificate trusted by each target and keep participant credentials and authority grants out of URLs, engine arguments and logs.

A sealed memory-only process can never be replaced in that room. If the owning broker is lost, use a fresh broker on the original journal and `await broker.retireLiveProcess({ scope, profile, epoch }, exited)` **only** under the trusted process supervisor. This fences the assignment immediately. Supply the original process's confirmed exit promise, never an operator timeout or a socket close. Rejection or missing confirmation leaves the room draining. Reopen with the same assignment to record a later verified exit. Interruption never releases an unsettled action or authorizes another grant.

Issue the grant and accept its connection on the same broker handle. After a clean loss issue a fresh grant; after an unclean broker exit a trusted operator opens a new handle against the original broker journal and calls `recoverOwner(previousEpoch)`. It atomically fences that epoch and issues the replacement grant, or marks an authority without a confirmed cut interrupted. Wait for the replacement session, run `RoomHost.restore` against the last confirmed game cut, then call `confirmRecovery` and let participants resnapshot. Old handles cannot freeze or interrupt the successor. Reconcile unknowns by lookup; never resend an irreversible submission or release rewards on interruption.

The local Beacon compositor uses `withSession` to serialize each synchronous game-journal write with broker takeover. The native Beacon factory requires that commit guard; a successful WSS write or a last-seen epoch is not a substitute. A split deployment must qualify an equivalent durable commit fence before running irreversible work.

For a local memory-only game that **cannot** restore physics, call `sealLiveProcess(assignment, session, pipe.exited)` on the same broker from the engine's synchronous `attached(session, cut)` callback. Never log or forward this session. Refuse a nonempty cut. The seal permanently prevents takeover or reissue for the room, even after a crash. Check the returned `assertCurrent()` at each operation. Stop the dedicated child on broker abort or `pipe.lost` and keep clients interrupted while the broker is `draining`. A kill request is not an exit. Keep the broker open until confirmed exit changes its state to `interrupted`; without confirmation, never reopen that room. Do not use this mode as a recoverable checkpoint or permission to settle an uncertain effect.

## Fixture and evidence

The original Beacon rules and [exact transcript](../../docs/beacon-v2.json) remain unchanged. Integration files are confined here: `addons/` carries the public room client, `beacon/player.gd` renders only recipient projections, `beacon/authority.gd` computes the original turn rules, and `beacon/native.mjs` journals the simulation. The lane, decisions, cutoff, and win conditions remain game-specific; no imported art or game-specific privilege is required to reuse the add-on.

The default Node replay uses in-memory sockets. `beacon/wss.test.mjs` is a separate opt-in, authorized Node-only loopback trial with ephemeral TLS trust and single-use participant credentials. It exercises the game and room upgrades, not an exported Godot client, browser focus or deployed isolation.

### Prepare a browser peer

Use `openPairedRoom` in `beacon/paired-room.mjs` from the trusted local controller. Supply a fresh journal directory and `transport` with the reviewed TLS `key`, `cert`, `WebSocketServer` and certificate-verifying Node `WebSocket`. Without a game factory this runs the first-party Node reference, **not** an engine. The HTTPS asset list serves only the peer and its modules. The browser must trust the disposable certificate in its own process; do not change the machine trust store.

- `invite('Ada', 'browser')` returns a page URL and a separate one-use invitation valid for up to 60 seconds. Open the page and enter the invitation in the private field. Transfer invitations over a private channel only. Do not log or put them in a URL. Use a separate tab per participant. A disconnect or loss of focus clears the view. Return to the same tab with a fresh invitation for the same name to resume.
- After the participant connects, call `offer('Ada', 'L')`. The participant chooses **Refresh**, then **Claim offered seat**. Repeat with Bo on R. Pick Push or Hold once per turn. Use `advanceTo(3000)` for the first cutoff and refresh both views to inspect the result. `committedCount()` counts game effects, not requests. Always `await stop()` in a `finally` block.
- The same-origin browser route is `/browser/room`. The opt-in `desktop: true` route `/desktop/room` accepts the native header shape separately. For future approved controller use, `invite(name, 'desktop')` and `invite(name, 'web')` give endpoint, one-use handle, room scope and admission fields for the sample UI. Neither option starts a player. Only the pinned Web build gets allowances for its exact inline script and style. No engine trial or live authorization follows from a browser-only run.

### Stage a controlled paired check

The default browser rehearsal commits automatically. For the [main trace](../../docs/beacon-v2.json), use `profile: 'controlled'` and `runPairedBeacon` from `beacon/paired-controller.mjs`. A controlled room delays each effect until the operator commits and acknowledges it. This is what distinguishes a pending revoked push from a push that already counted before withdrawal. Pass one named participant port per person; `exchange` must use that participant’s public client and return the actual reply. Keep Node-only stale, conflicting and repeated submissions separate from UI actions; do not rewrite player messages to fit the trace.

`authorizeOperation` must check independent authority before attaching external inputs. It does not itself grant permission or replace ongoing scope, expiry and stop checks. Keep recipient observations in memory and private. A gateway capture is a protocol observation, not a rendered frame. Use a separate, time-matched observation of board and seat. Authority loss requires interruption and fresh attachments; never turn an uncertain delivery into an automatic retry.

Keep the browser origin stable across a controlled restart. All old attachments, grants and offers must still be discarded. Each participant port returns ordered `frames` containing the original `kind` and `envelope`, plus `replyId` for a reply and `request` for an action. A `sample` reads the visible board and authority, with the originating message ID and foreground visibility. A Godot port can use the current projection event; it must not fabricate a snapshot reply to match the controller clock. `wire` retains original timestamps while `observations` records which source message was visible at each sample. Reference-only controls prove protocol behavior, never what a player saw.

- **Web:** pass the trusted immutable build root as `webDirectory`. The operator checks the pinned manifest and all nine Web files before serving `/index.html`. The generic browser peer gets no inline permission. Do not infer WebGL, keyboard or lifecycle compatibility from file verification.
- **Windows:** `dotnet build platform/godot/beacon/windows/BeaconPanel.csproj -c Release` builds a controller library, not a launcher. On a separately approved run, keep the entire launch directory immutable and verify the executable and PCK before starting. Enable the player’s accessibility interface with `--accessibility always`. Pass only the newly launched process and its verified directory to `BeaconPanel`, from a separate controller thread. It addresses the six named fields, buttons and visible labels in that process alone. Never use the global clipboard or send desktop-wide input. Stop if the interface is absent, ambiguous or times out. Treat a returned invocation as a request, not a receipt. Use temporary application-scoped CA trust only, never disable TLS validation.

Godot 4.8 has no `--certs` argument. For a separately authorized Desktop trial, stage the two verified files in a fresh private directory, not the retained build. If the template supports project overrides, set only `network/tls/certificate_bundle_override` in the adjacent `override.cfg` to the absolute path of the operator’s temporary **public** CA bundle. The server certificate needs an IP SAN for `127.0.0.1`. This replaces the game process’s default trust list. Keep private keys outside the player directory and remove the trial copy and CA afterward. Check that untrusted and wrong-host certificates fail. If the override or accessibility interface is unavailable, stop; never relax TLS or send keystrokes to another window. Neither capability is confirmed by an offline build.

Offline protocol and byte checks (no exported UI):

```sh
node --test platform/godot/beacon/browser-transport.test.mjs platform/godot/beacon/paired-controller.test.mjs
```

Set `BAGLE_BEACON_BUILD_DIRECTORY` to the retained reviewed build root for the opt-in Web inventory and tampering checks. To run the other offline checks:

```sh
node --test platform/godot/authority.test.mjs platform/godot/beacon/native.test.mjs platform/godot/beacon/replay-sidecar.test.mjs
```

The headless reference uses **Godot 4.8 Standard**. In an authorized, isolated copy, run `godot --headless --editor --path platform/godot --import --quit`, `godot --headless --path platform/godot --script res://beacon/strict_json_test.gd`, then `node platform/godot/beacon/replay-sidecar.mjs <absolute-godot-console-binary>` (headless simulation plus local fixture peers).

The two source presets require matching templates: Windows desktop x86_64 and single-threaded Web over HTTPS on a WebGL 2 browser. Desktop and Web exports each still need the unchanged transcript with a browser peer, hidden-tab/focus-loss and stale-controller checks, visible state/effect comparison and the verified TLS carrier. Pin the exact revision, binaries/templates and parameters, endpoints, consent, limits, stop/unknown handling, teardown, rights and evidence rules before any such operation.
