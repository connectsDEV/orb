# PartyServer carrier for private room v2

Use `createBoundPartyRooms` from `./worker.mjs` with a trusted game factory, a server-side credential verifier, the **exact** HTTPS server origin and an explicit list of browser origins. See `worker.d.mts`. Bind the room class to SQLite storage. Use one server-issued room scope across the host and clients. Import `createPartyRoomClient` from `./client.mjs` in the browser. Transport changes do not change game rules, seat authority or the [public protocol](../../docs/room-v2.md). The [Beacon Worker](beacon-worker.mjs) is a loopback-only conformance application, not an authenticated deployment preset.

A participant uses its own private short-lived token, not the host or game token. Join once with a fresh admission. On physical loss, keep the last contiguous cursor, dispose the old carrier, reconnect with a valid session and explicitly `resume`. Re-read current authority and deadline. Do not resend inputs or interpret a WebSocket upgrade as a successful action. Resolve uncertain submissions before transferring an occupied seat. A reconnect is not evidence of durable event replay.

## Recover the Bellwake B game locally

The room journal holds admissions and receipts, not the game's board. For the
reviewed Bellwake B server only, `openRecoverableGame` in `recoverable-game.mjs`
adapts its synchronous in-memory exchange to `DurableRoom.openGame`. Pass the
unchanged definition, exact room scope, reviewed artifact stamp and a separate
SQLite store per room. Start with a fresh store, then reopen that same store
for the room and game log. The host must implement `writeAlarmSync(deadline)`
inside the caller's SQLite transaction, clearing the alarm for `null`.
The asynchronous Worker alarm API is not a replacement for this local fence.
The stamp must cover the executable game bytes, not just the public schema.

The adapter logs commands before applying them. On restart it rebuilds the
board from the ordered local log, not by resending a player's action. A failed
write or ambiguous acknowledgment fences the handle. Reopen the same database
and reconcile the existing submission; a room reservation without a committed
game command must stay unresolved. Do not use this replay model for external
calls, payments, wall-clock decisions or games with nondeterministic effects.
The whole log and read receipts are retained for this short match, with no
compaction. Opening a new owner fences the previous handle, including writes
to the room journal. The live alarm reconciles submitted moves by outcome
lookup even if the host closes before confirmation. It never replays a
provider operation. Local reads and writes here do
not measure bucket traffic or imply a distributed lease.

After separate approval, point `BAGLE_BELLWAKE_B_DIR` at a trusted immutable
local directory containing the reviewed `server.mjs` and `rules.mjs`. From
`platform/rooms`, run `node --test recoverable-game.test.mjs`. The test checks
both file digests before loading the game and uses fresh local Node processes.
Without the directory the game cases are skipped. Neither the game files nor
a distributed runtime are supplied. This is not proof of leader election,
bucket durability, encrypted transport, or a hosted failover time.

## Reproducible local comparison

This exercise requires a supported, isolated host with permission to install and run the toolchains. Do not run a migration or start Cloudflare services from the evidence checkout. Use Node 26.13.1, npm 12.2.3 and separate locked dependencies in this directory and `../cf`. The control lock keeps its historical metadata name; this directory contains the maintained transport, not the archived prototype. `cf` 1.4.0 is primary. Its local delegate needs a declared Wrangler installation. The staging command links the reviewed installations into a fresh local project, without changing either lock. Do not copy that project as a release. Wrangler 4.177.0 and its `wrangler.jsonc` remain an independent control. The two use different configuration formats. Never apply either fixture configuration to a managed account.

For a separately authorized Windows 10 experiment only, set `BAGLE_EXPERIMENTAL_WINDOWS_10=1` on the comparison driver. Results describe that machine, not vendor support. Set `BAGLE_ROOMS_CLIENT_BUNDLE` to the absolute path of the reviewed browser bundle when building in a disposable directory. Keep the same bundle for each host.

After separate provisioning, from this directory:

```sh
npm test
npm run build
node ../cf/project.mjs ../cf-local
npm run conformance -- node node.json
```

Open the local URL, run the transcript and retain the host report privately. For a separately authorized runtime run, give each target a **new** persistence directory, an ephemeral local-only `BAGLE_FIXTURE_TOKEN` and `BAGLE_FIXTURE_CLOCK=seeded` in its private `.dev.vars`; the driver needs the same fixture token. Never place secrets in the repository. Bind loopback only. Launch `node node_modules/cf/bin/cf dev -- --ip 127.0.0.1` from the staged project or `npx --no-install wrangler dev --local --ip 127.0.0.1` from this directory. Do not run them against the same state. With the selected local URL, run:

```sh
npm run conformance -- cf http://127.0.0.1:8787 cf.json
npm run conformance -- compare node.json cf.json
```

For a separately authorized standalone comparison, use the same prebundled Worker and `workerd serve ./wrangler.jsonc --env-file .dev.vars --data-dir <fresh-store> --socket-addr http=127.0.0.1:8787`. Select `workerd` instead of `cf` and record a distinct report. Failure to observe eviction or a recovered connection is not a successful portability result.

To test single-node process recovery, start standalone on fresh local SQLite storage with the seeded clock. Run `npm run conformance -- restart http://127.0.0.1:8787`. At the prompt stop that process, confirm it exited, and launch the identical pinned binary and bundle with the same store, token and address. Type `ready` after it starts listening. The probe requires loss of the old connection, a new instance with the original SQLite marker, a new connection epoch, the previous lease, refusal of old input and one confirmed effect. This tests one trusted application only, not tenant isolation or distributed failover.

Repeat for `wrangler` with a distinct report. Repeat on fresh state with `BAGLE_FIXTURE_CLOCK=wall` and `npm run conformance -- wall http://127.0.0.1:8787` for real alarm behavior. Retain failure evidence and independently checked delivery, deadline, accepted effect and physical socket observations. Test relay loss and record storage, memory and latency independently on each host. No network credentials are needed for the offline unit checks. The installed binary, hibernation and actual browser results on each host must be verified before claiming parity. No standalone workerd or managed availability result is implied.
