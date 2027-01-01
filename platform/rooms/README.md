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

## Rehearse conditional object recovery in Node

`openConditionalGame` in `recoverable-game.mjs` wraps the same pinned Bellwake B
exchange with an **asynchronous** game journal. It is a separate preparation
path: `DurableRoom` still uses its synchronous SQLite room journal for
admissions, seat receipts and delivery. The conditional path is not a
drop-in replacement for that room store and does not run a WebSocket host.

Give each room one object in a trusted store. `read()` must return `null` or
`{ version, value }`, where `value` is a string; `readVersion()` returns just
the current version, or `null` if absent. Both reads must be linearizable.
`compareAndSwap(expected, value)` must atomically create only if absent when
`expected` is `null`, or replace only that version otherwise. It returns a new,
never-reused version on success and `null` on a failed condition. Do not
delete, roll back or overwrite a live journal outside this contract. A write
can throw even if it committed. No retry is automatic; discard the fenced
handle, explicitly acquire a successor and look up the existing submission.
Opening the adapter is an explicit ownership transfer, not lease expiry or
leader election. `head()` reports the acquired owner generation and committed
game sequence.

Only membership, submissions and checkpoints are journaled. Replaying a
journaled request returns its deterministic reply; a different payload with
the same mutation message ID or submission ID is refused. Advance, projection,
lookup and restore are live reads rather than durable receipts, so the caller
must reserve mutation IDs for mutations. In particular, each physics tick adds
no writes. This short-match journal rewrites the object on a committed change
and has no compaction. Do not use it to replay payments, provider calls or
other external effects.

Each committed submission also leaves a durable wake until `acknowledgeAlarm`
succeeds. `nextWake()` returns `0` when terminal lookups are due immediately
and `null` otherwise; `alarm()` returns their outcomes. The host must poll or
arrange to wake from that state on takeover and acknowledge a submission only
after its outcome is durable at the consumer. Delivery can repeat until then;
the consumer must deduplicate by submission ID. Wake completion is fenced by
the same CAS, not by a separate host timer or an asynchronous timer masquerading
as a synchronous transaction.

With the verified archive as above, `node --test --test-name-pattern='conditional|takeover while' recoverable-game.test.mjs`
runs local asynchronous object conformance. That store is in-process only.
It does not demonstrate a bucket, remote failover, encrypted links, measured
outage, write latency or cost.

### Rehearse the room and game together

`openConditionalRoom` in `recoverable-game.mjs` uses the same trusted
conditional storage interface, with a **fresh object per room**. Pass the
reviewed game definition, exact room scope and reviewed artifact stamp.
Do not point it at a game-only object or a SQLite room from another host.
Use a consistent wall clock across acquiring hosts. The caller authenticates
grants before passing them to `connect` or `hostCommand`; `create` and `admit`
are trusted host calls. The returned participant connection accepts public
room v2 commands and can `poll` or `disconnect`. On takeover the participant
must connect again and send `resume` with its member ID and last delivered
cursor. If the old connection was still active, resume grace starts at
takeover; it starts earlier if the old grant or idle window expired earlier.
Acquiring an existing room takes two conditional writes. The first fences
the old owner; only then does recovery start the grace clock. The second
publishes the restored state before serving participants. A later takeover
preserves recorded disconnect times. If acquisition stops between writes,
only the previous room state is recoverable, still bounded by the original
idle and grant expiry. Socket identities and history do not migrate.
`dispose` releases only the local adapter.

One operation commits the game log, room state, receipts, undelivered events
and next wake together. The trusted host reads `nextWake()` on acquisition
and after its operations, then calls `alarm()` when that deadline is due.
`pulse()` leaves a due wake for `alarm()` rather than advancing past it.
There is no separate scheduler acknowledgment. A version conflict, storage
error or lost acknowledgment leaves the owner unusable. Acquire a successor
explicitly; do not automatically resend uncertain work. Resume from the
current projection and reconcile an uncertain move using the original action
key and payload. Receiving an event exactly once is not guaranteed; the
adapter does not recover an initial join reply if the participant has no
member ID.

The adapter supports short matches with at most 32 local participant connections
and a 2 MiB committed object. For a reviewed definition other than Bellwake B,
the trusted host must explicitly select `replayProfile: 'deterministic-no-ticks-v1'`
and stamp the exact executable. That profile requires a synchronous,
deterministic in-memory exchange, with no time-dependent decisions, start
gate, private projection, effects on advance, or external side effects. Each
accepted submit must be reconstructible from the committed log and answer a
terminal lookup. Use a fresh object for this format; there is no log
compaction or migration.
Clock-only `pulse()` calls produce no object write; the volatile tick is not
a durable delivery cursor. Continuous input,
external game acknowledgments, hibernation, drain/activate, timed leases,
payments and provider calls are not supported. The object contains trusted
room data and must not be public.

With the same verified archive directory, run
`node --test --test-name-pattern='conditional room' recoverable-game.test.mjs`
from `platform/rooms`. These cases use separate local SQLite connections to
a real conditional object with faults before and after commit. They exercise
public participant resume and terminal reconciliation, not a physical
WebSocket host, remote storage, network failover, outage, write p95 or cost.

## Recover one leased room across local workerd processes

This is a separate experimental **Windows x64 loopback** trial, not hosted deployment, a public endpoint or a Linux cluster. The same approved Bellwake B game modules run unchanged. Each standalone process has its own private SQLite workspace. The room and game have one authoritative commit point: a shared conditional object. The Node fixture uses an in-memory SQLite compare-and-swap store behind HTTP. Its write timings include receiving the body and committing to that local store; they are not cloud performance or durability evidence.

1. After separate build approval, use Node 26.13.1 and immutable copies of the reviewed Build B directory and the pinned executables from the room lock (`@esbuild/win32-x64` 0.28.2 and `@cloudflare/workerd-windows-64` 1.20261223.1). From this directory run `node conditional-build.mjs <tool-directory> <game-directory> <new-directory>`. It compares hashes and sizes, builds only the carrier and copies `server.mjs` and `rules.mjs` verbatim. Keep the printed four-file stamp under independent review. No game bytes or third-party tools are bundled with this source package.
2. With separate execution approval, the trusted supervisor imports `rehearseConditionalWorkers` from `conditional-rehearsal.mjs`. Pass `{tools, directory, stamp, expiresAtMs, signal}` with approved absolute immutable tool and built-bundle directories, the separately retained stamp, an exclusive Unix millisecond deadline at most three minutes away, and an abort signal. Allow 30 seconds for the transcript after both listeners start. Use only a fresh private scratch root and an external process lifetime bound. Do not give this operator capability to an application or user. Each host has separate local-only control, player and object grants. No real accounts or charges.
3. The driver joins and obtains the amber seat through a physical WebSocket. Five idle pulses must not write the object. The fixture commits the selected move but drops the write acknowledgment. Both old sockets must be interrupted. The successor acquires, reconciles the pending wake and restores the original seat, board and action outcome after reconnect. Reusing the same action must not play another turn. Require a redacted receipt and verified process and scratch cleanup. A missing result is unknown, never permission to retry a real action.

`conditionalObject({url, token, fetch})` is a narrow adapter for one private reviewed conditional-write endpoint. It requires linearizable GET and HEAD, a fresh strong ETag for every committed write, atomic `If-None-Match: *` and `If-Match` PUTs, and 412 on conflict. Content-derived tags that can repeat after restoring old bytes are not sufficient. Only the fixture URL may use HTTP. The local Worker restricts outbound connections to IPv4 loopback and does not operate a remote store. A new provider needs its own authority, identity checks, encrypted transport, conditional-write proof and fenced failure trial. The local driver never meters or bills an external effect.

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
