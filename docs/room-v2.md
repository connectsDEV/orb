# A game author’s contract for `bagle/room/v2`

This is a specification and [conformance transcript](beacon-v2.json), not a shipped runtime. Keep the game’s entry point, clock, assets, physics, legal moves and outcomes. Supply one **game harness** on the authoritative side. A controller gets a projection and proposes a move; only the game confirms an effect. First-party games use [the same public interface](adr/0001-public-harness-interface.md).

## Install a private web game

On Windows x64 with Node 26.13.1 and its bundled npm, choose a **new** directory outside this checkout. From the repository root:

```powershell
node platform/install-web.mjs D:\games\last-light
cd D:\games\last-light
npm start
```

Open the printed loopback URL independently in two tabs. In a second terminal in that directory run `npm run check -- http://127.0.0.1:PORT` with the printed port. This checks installed and served versions, game profile and anonymous refusal, **not play**. A static page, missing host or incompatible package fails. Create a private room, invite a player, join by code in the other tab, ready both and start. Sun takes two, Moon takes one: both should see four lights. Take the last light to win. Stop with Ctrl+C; local rooms and game state do not survive a restart.

The installer packs private `@bagle/room` and `@bagle/lobby` 0.2.0, then installs only those tarballs offline without lifecycle scripts. Keep the tarballs with the generated lockfile for `npm ci --offline --ignore-scripts`. No checkout links, wallet, cloud account or global packages. To remove the standalone project, stop it and remove its directory.

**Creator changes:** [package.json](../platform/web/package.json) adds two file dependencies and `start` / `check`. [host.mjs](../platform/web/host.mjs) connects the public Room functions to `listenLobby`; retain [check.mjs](../platform/web/check.mjs) for the host probe. Replace [game.mjs](../platform/web/game.mjs) with your trusted game harness, match the seats, bot selection and finish condition in the host, and mount your renderer in [play.mjs](../platform/web/play.mjs) and [index.html](../platform/web/index.html). Never import game authority into the browser. Last Light is a first-party example, not independent adoption. Its effects are in memory, not durable evidence or a payment.

## Try the private browser bindings

The Last Light trial below changes the renderer, not the rules or membership. Separate applications also exercised each binding in local Chromium tabs on Windows x64:

- **React — Afterglow Lock:** after two board remounts, click listener counts stayed unchanged and one action produced one confirmed receipt.
- **Phaser — Wickway:** two scene restarts kept one canvas and two player sprites. A single move updated both players’ views.
- **Three.js — Prism Berth:** a late spectator saw the public board but not a pilot’s private draft, including after a WebGL2 renderer remount.

These were agent-run local trials. They do not establish hosted or device support.

On Windows x64 with Node 26.13.1, bundled npm and Chromium, no editor required, use a fresh directory and a separately approved install. This trial uses the seven integrity-pinned registry dependencies in `platform/renderers/package-lock.json` including Windows esbuild 0.25.12. The five private packages come from offline tarballs, not source links. Lifecycle scripts are disabled.

```powershell
node platform/bindings/install.mjs D:\games\bindings-trial
cd D:\games\bindings-trial
node bindings.mjs
```

Open the printed URL independently in two tabs. Select a renderer in each, enter names, opt in to matching, find a public match, ready both, then start from the first tab. Keep the same lobby while switching. Compare the count, disabled controls on the inactive side and the number of action requests. A reconnect or renderer switch is not another action.

| Private package | Browser target | Creator integration and adverse check |
| --- | --- | --- |
| `@bagle/react` 0.1.0 | React + React DOM 19.3.1 | [Provider and hooks](../platform/bindings/react/demo.mjs). Remount twice and take one light. Expect a single POST and outcome. |
| `@bagle/phaser` 0.1.0 | Phaser 3.90.0 Canvas | [Scene binding](../platform/bindings/phaser/demo.mjs). Restart the scene and take a light; check for a single board and movement, not a duplicate seat or handler. |
| `@bagle/three` 0.1.0 | Three.js 0.182.0 | [Object binding](../platform/bindings/three/demo.mjs). Join a running room as a spectator. Switch away and back; the delayed view must never include active-player affordances. |

The [consumer change](../platform/bindings/switch.mjs) selects `mountGame` at `mountLobby` and disposes the previous renderer before handing over the draft. The [host](../platform/bindings/bindings.mjs) bundles those entries locally and gives Phaser its own disposable window. For one framework, install only its reviewed tarball alongside the matching framework and Room/Lobby 0.2.0, import its public interface as in the linked demo, and adapt the projection and controls to your own game. No Beacon import. To remove, dispose the renderer, restore the original entry point and remove its `@bagle` package with `npm uninstall --offline --ignore-scripts` in the consumer. For the disposable trial, stop the host and remove the trial directory instead.

## Inspect a rejected action

On the trusted Node 26.13.1 host only, add this to the creator’s existing room handler (`@bagle/room` and `@bagle/lobby` 0.2.0). Keep the inspector out of browser assets, player sessions, public logs and spectator views. Possession of the server object grants access; a room ID, invitation or participant token does not.

```js
const inspector = lobby.inspectRoom(roomId); // or host.inspectRoom(scope) for a direct Room host
const attempts = inspector.timeline();
console.table(attempts);
const pending = attempts.find(row => row.effect === 'unknown' && row.submissionId);
if (pending) console.table([await inspector.reconcile(pending.actionId)]);
```

The timeline lists the last 128 Room action requests and authenticated lobby action refusals for this process and room, not admission errors, transport failures before dispatch or a durable audit log. The action ID identifies a request; retries can share a submission ID. Generation and revision are diagnostic values, not proof of authority; a lobby refusal can lack either. `expired` means the deadline passed; `revoked` means that controller no longer holds the seat. `not_sent` describes that attempt only. A proposal with `unknown` effect may already have changed the game. Reconcile by ID, never by resubmitting. A terminal `applied` or `rejected` receipt comes from Room's game record, not a payment. Missing history is not a refusal or a safe retry.

## What changes, and what stays frozen

Reference tree: `5776d0fcffe89b38d93558bae630969bdf49e2fc`; specification starting tree: `3e799f89665149fa6e40f6d525d39ba2285528e1`. These are input revisions, not a platform release. Keep original authorship, modification dates and notices separate from later work. Do not backdate a port or change a contest export.

| Existing path | Reuse | Do not generalize |
| --- | --- | --- |
| [Night Council](../kit/examples/council/game.mjs) | `readSeat`, `tryApply`, then acknowledgment of the actual game result | In-house starter: five policies, seat 1 guest or policy, seat 4 last. Not independent adoption. |
| [Orbit school snapshot](../examples/detention/school/guest.js) | A bounded guest decision; recover the original pending submission before fallback | The game owns its meeting and private facts. The permitted snapshot is not the independent upstream host. Preserve [credit and fonts](../examples/detention/NOTICE). |
| Historical Ship study (separate source) | Its .NET game harness and seat authority demonstrated filtered views, immediate revoke and late native outcomes. | Its bridge and upstream notice belong to the separate study, not this Kit. |

The [v1 kit](../kit/README.md) remains loopback-only. Its seven-seat grammar and frozen `plurality-7-v1` commitment/tally profile are not a room version, a generic choice type or proof of input origin. Never select a proof by guessing from a room or voter count. Keep its [parameter manifest](../kit/parameters/plurality-7-v1/manifest.json) and [local example](../kit/evidence/local.json) unchanged. The [Kit receipt verifier](../kit/receipt.mjs) separately checks recorded evidence; neither a room acknowledgment nor a self-consistent receipt attests to ledger inclusion, service delivery or payment. Ordinary rooms need none of those modules.

## Implement once

Ship a versioned game definition (public state, observation, action, input and directed event schemas), plus the trusted game harness below. Its host-facing operations may cross a process boundary. An unrelated room host needs only that definition, protocol and an authenticated connection to the game harness, not the game’s source, a specific engine, or access to its canonical state. Browser, .NET and native clients consume the same public projection and command contract. Never execute uploaded game code in a shared room process.

| Game harness operation | Author’s responsibility |
| --- | --- |
| Membership change | Decide which roles are playable or observable and when. The server admits members and binds controllers, not the game client. |
| Project for one recipient | Return public state, only that recipient’s authorized observation and legal typed choices, decision revision and deadline. Re-evaluate when role, phase, life, channel or consent changes. Spectators get public state only. |
| Validate and transition | Validate the current scope, turn, choice and payload again at the commit point. Consume latest valid frames on the game clock. Resolve timed turns and defaults without waiting on transport, inference, proofs or payment. |
| Apply and reconcile | Commit a reliable submission exactly once with its effect ID and terminal outcome, or explicitly reject without effect. Support lookup by submission ID across restart. `TrySubmit`/enqueue is not confirmation. |
| Checkpoint and restore | Save the game’s authoritative revision, clock/deadlines, deterministic continuation state and outcomes at a consistent cut. Restore before reopening admission. Keep protected state game-side; the room stores a checkpoint reference, not a public dump. |

### Trusted exchange

Use an authenticated **game-only** channel bound at setup to one scope and definition. Each host call is `{version,scope,messageId,op,data}`; the game harness returns `{version,scope,messageId,result}` or `{version,scope,messageId,error}`, echoing the host’s ID. Order calls per room. Same ID and same request returns the recorded result without reapplication; changed contents conflict. A game process is not a member. Only `acknowledge` travels back as a new request using the control envelope below. Process deadlines and revocations in the same authoritative order as commits, not in client arrival order.

| Host → game harness | `data` | `result` |
| --- | --- | --- |
| `membership` | `memberId`, `change` (`join`, `leave`, `claim`, `revoke`), `authority` (affected binding or null) | `{accepted}` boolean; a refusal denies join/claim, never prevents leave/revoke. A successful revoke fences this generation against future commits. |
| `project` | `memberId`, `authority`, `tick`, `serverTimeMs` | `{public,private,choices,deadlineMs,decisionId}` for that recipient. The game keeps `decisionId` stable for the same decision basis, including consumption. The host maps a new ID to a fresh revision, persists the mapping and sends only the revision to clients. |
| `submit` | `submissionId`, `memberId`, `seatId`, `generation`, `revision`, `decisionId`, `deadlineMs`, `choice` | Resolve the original revision to the game’s `decisionId`; the game rechecks that decision at commit. `{status}`: `proposed` means queued; `rejected` is a definitive refusal before dispatch. Report an enqueued outcome separately via `acknowledge`. |
| `advance` | `tick`, `serverTimeMs`, `frames` (array of `{seatId,generation,epoch,frame,sampleTick,expiresAtMs,value}`) | `{events}`: zero or more `{memberId,authority,name,value}`. Revalidate the target binding at delivery; refresh projections after transitions. A repeated tick cannot advance twice. |
| `lookup` | `submissionId` | `{status}`: `unknown`, `proposed`, `applied` or `rejected`. Only a durable terminal answer can resolve a possible dispatch. Use the same acknowledgment path to record it. |
| `checkpoint` | `tick` | `{checkpointId,tick}` referencing a consistent game-side cut. |
| `restore` | `checkpointId`, `tick` | `{restored}` boolean; require matching scope, build, cut and durable outcome journal. Recover later commits before exposing state or hold the room unavailable. |

Where host and game cannot commit together, the game’s durable generation fence and submission journal decide races. Invalidate client access immediately when revocation starts. Do not report a completed fence until the game confirms it; disconnected authority must fail closed for new effects. Pending outcomes still require reconciliation. Neither a local enqueue nor a successful network write proves a game commit.

## Protocol and authority

One UTF-8 JSON object per message. Require an exact `version: "bagle/room/v2"` on every request and response. The first request selects that version and the pinned game definition; the server echoes the selection or refuses `unsupported_version` or `unsupported_game`. No fallback. Reject duplicate object keys, unrecognized fields at any depth, missing fields, invalid types, non-finite values and integers outside the JSON safe range. Game payloads must satisfy their closed, bounded build-specific schemas; no evaluation of expressions or arbitrary method names. Use opaque, case-sensitive, nonempty string IDs. Equality is exact, never based on a display name.

Authenticated connection context supplies the principal and privilege; identifiers, role labels, invite links and past messages are not credentials. `create` uses the authorized project/build binding. All subsequent requests carry `scope: {projectId, buildId, roomId}`. These IDs are server-issued, immutable for a room and checked against the binding **before** lookup or replay. A rematch gets a new room. The server owns member IDs, seat bindings, controller generations, connection epochs, message and submission IDs, ticks, revisions and delivery order. Caller-supplied keys and frame counters are not authority. Keep credentials transport-private and out of logs, fixtures and snapshots.

Requests have `version`, `op`, `data`, and (except `create`) `scope`. The following are the exact `data` fields. Empty means `{}`. Server-only and game-only methods are not exposed as player privileges. Serialize changes within the room, including races for the last slot or controller. Reject with no new effect on failure.

| Operation | Caller and data | Result and invariant |
| --- | --- | --- |
| `create` | host: `gameId`, `definitionVersion` | New scope, locked definition and initial public state. |
| `join` | participant: `gameId`, `definitionVersion`, `admission` | Consume one unexpired admission atomically; return member ID and connection epoch. Start as spectator, no lease or funds. |
| `resume` | authenticated returning member: `gameId`, `definitionVersion`, `memberId`, `after` | Validate session and last acknowledged delivery cursor. Fence old connection, advance epoch; return current authority and safe catch-up or fresh snapshot. |
| `leave` | member: empty | End membership, invalidate resume, revoke leases. A transport drop alone is not leave. |
| `observe` | member: empty | Subscribe to current projection and subsequent updates; no authority change. |
| `offer` | host: `seatId`, `memberId`, `expiresAtMs` | Issue one expiring offer for a vacant, non-draining seat. Return `{offerId,seatId,expiresAtMs}` and deliver that object only to the target as an `offer` event. |
| `claim` | offered member: `offerId` | Atomically recheck eligibility and consume. At most one active lease per member and one holder per seat. Reject a second seat as `unavailable`. Issue a strictly increasing generation on this seat and invalidate outstanding offers for this seat or member. |
| `revoke` | host or current holder: `seatId`, `generation` | Immediately fence proposals, queued frames and private output; retain only reconciliation of past submissions. Return vacant or draining. |
| `snapshot` | member: empty | Public state plus current authorized projection, fresh delivery cursor and server time. Not the game checkpoint. |
| `action` | holder: `seatId`, `generation`, `revision`, `key`, `choice` | Reliable typed choice. Return the original submission ID and status on exact retry by an authorized caller. |
| `input` | holder: `seatId`, `generation`, `epoch`, `frame`, `sampleTick`, `value` | Disposable control sample; latest valid frame wins. No irreversible action or effect confirmation. |
| `acknowledge` | game harness: `submissionId`, `outcome` | Bind a terminal `applied` or `rejected` to the original submission. Never attribute it to a successor. |
| `close` | host: empty | Stop admission and simulation, revoke access, invalidate offers and discard frames. Retain durable outcomes and allow game-only reconciliation of unresolved work; never reuse the room. |

Replies carry `version`, `scope` when authorized, `messageId`, `tick`, `serverTimeMs` and exactly one of `result` or `error`. The request transport pairs a reply with its request. A member delivery additionally carries `sequence` and `epoch`. A projection result has `public`, `private` (null if none), `choices`, `revision`, `deadlineMs` (null if none) and `authority` (null or `{seatId,generation}`). A directed game event carries `name` and typed `value` only to the currently authorized target, never another client or a global replay log. No stack, private payload or foreign identifier in errors. `error` is a stable code: `malformed`, `unsupported_version`, `unsupported_game`, `forbidden` (including wrong scope), `expired`, `revoked`, `stale`, `conflict`, `unavailable`, `pending_effect`, `illegal_choice`, `already_acted` or `closed`. A protocol refusal is not the game’s terminal `rejected` acknowledgment.

`create`, `join` and `resume` begin their respective connections. Check `gameId` and `definitionVersion` against the permitted build **before** consuming admission, rotating a session or decoding game payloads. Successful results echo both values; a mismatch cannot update the room. Return `{gameId,definitionVersion,public}` on creation with the new scope in the envelope; `{gameId,definitionVersion,memberId,projection,offers}` on join/resume, with only this member’s still-valid offers. On catch-up, deliver authorized missed events in sequence before the current projection; on a gap use the snapshot instead. Invalidate old offers on leave, close and expiry. Admission issuance and authentication belong to the trusted host, not to a client-supplied principal field.

For `observe` and `snapshot`, `result` is the projection. `claim` returns `{seatId,generation}`, `revoke` returns `{status}` (`vacant` or `draining`), `action` and `acknowledge` return `{submissionId,status}` (`proposed`, `applied` or `rejected` as applicable). `input`, `leave` and `close` return `{}` on success, not a commitment to apply a frame. Push deliveries use the same member reply envelope with `result: {name,value}`; reserved names `projection`, `offer` and `outcome` carry the projection, targeted offer and terminal action result respectively. Direct `outcome` only to the still-authorized original holder. An expired offer or revoked binding cannot be restored from a queued event.

### Ordering, privacy and recovery

- Server time and deadlines are integer UTC milliseconds. A decision is valid strictly before its deadline; settle due turns before handling an equal-time arrival. Ticks are server simulation counters, not milliseconds. Persist logical time and deadlines; do not extend a turn after sleep or restart. A game may use different decision revisions per recipient. Advance a revision when opening a new decision or changing its basis. Consuming the current decision suppresses choices but does **not** open another revision. For a consumed seat, exact retries remain readable and a new key in the same decision returns `already_acted`. Never invalidate or notify another player merely because a private simultaneous intent arrived. Keep deadline metadata so a new action against a just-expired window returns `expired` even after the tick advanced.
- Deliver strictly increasing **recipient-local** sequences. `after` is `{epoch,sequence}` from the last contiguous delivery consumed by this member, or null for no cursor. Bind it to the authenticated session’s own stream; the numbers never select another stream. Reject future cursors. Recheck permissions before any replay. On missing history, null cursor, unknown epoch or changed permissions, resnapshot instead of replaying obsolete private data. Drop queued messages on the old connection. Never send canonical hidden state for client-side filtering. A reconnect cannot reclaim a revoked generation. After grace expiry revoke; require fresh admission if membership expired.
- For frames require the exact current epoch and generation and a strictly increasing nonnegative `frame` within that lease/epoch. `sampleTick` references a server tick issued to that connection, with a server-recorded issue time. The definition pins `maxInputAgeMs` in 1–250 ms. Only the server computes `expiresAtMs = issuedAtMs + maxInputAgeMs`; a client cannot supply it. Check `[issuedAtMs, expiresAtMs)` at admission **and at the game transition**, including after queueing or inter-process transit. The game harness uses current authoritative time, not dispatch time. If clocks differ require the entire bounded interval of possible server times at consumption to lie inside that window; with unknown skew discard the sample. For example, issued at 1000 with a 50 ms bound, forwarded at 1049, consumed at 1050 → discard. Recheck current epoch and generation at consumption. Drop unknown, future, duplicate, older or expired samples. This bounds freshness of the server reference, not the age of physical device input. Clear on disconnect, revoke, restart or expiry; use the game’s neutral fallback. Never replay a frame after reconnect.
- For actions, first authenticate and check scope and live holder. Key by scope, member, seat, generation and opaque caller `key`; bind the entire validated choice and decision revision (object order immaterial). Same key with changed contents → `conflict`. Identical retry returns only that submission’s known status, even after the decision closes; it never dispatches again. An old controller cannot query private history. For a new key validate current revision, deadline, typed choice, permissions and absence of another unresolved irreversible action on that seat.
- Persist key, non-reversible content fingerprint, submission ID and original scope **before** dispatch. Protect low-entropy private choices against enumeration; do not persist raw dialogue, credentials, proof witnesses or plaintext private choices in the room journal. `proposed` means reserved, **not applied**. The game orders commit against revocation and the deadline. Persist effect ID (the submission ID), state change and outcome atomically, or use a durable game-side fence and outcome lookup providing the same guarantee. A pre-dispatch cancellation is safe only with proof no dispatch can arrive. After possible dispatch, a lookup miss is not rejection. Recover by reconciliation, never speculative re-execution.
- An unknown outcome blocks new irreversible work and reassignment on that seat, not ticks, other seats or the game’s own timeout rules. Revoke cannot undo a committed action. Fence delayed originals before acknowledging rejection. Accept a matching late game acknowledgment even after revoke or close, release the drain once, and return the recorded result for an identical repeat. Reject a conflicting outcome or unknown submission. A late report never applies a second move or rewinds a resolved turn. The game resolves from what it actually committed before cutoff, not the room’s receipt timing.

## Public acceptance transcript

[Beacon v2.1](beacon-v2.json) · SHA-256 `66167819ac454f87768b5f7dc69027fb058b3e41d38606affb77d8608874ffc8` (UTF-8, LF). This is an original conformance fixture, not an engine, playtest or showcase. Every consumer uses the same ordered inputs and visible assertions; compare logical outcomes, not clock jitter or random ID bytes.

Two seats move one beacon on cells 0–8 starting at 4. L pushes left, R right. Each side may commit one `push` or `hold` per turn. A missing choice is hold. Do not reveal the opponent’s intent before resolution. At each 3,000 ms cutoff both pushes cancel, otherwise a single push moves one cell. First endpoint wins; after turn 15 the nearer endpoint wins or center ties. Freeze the final board. Render cell, turn, both public controller labels (including vacant/draining) and winner visibly; show only the recipient’s own private intent/status and permitted controls. Acknowledging an intent confirms recording it, not a guarantee of movement.

Rows use `[elapsedMs, operation, ...arguments]` against a synthetic server clock, in file order. They are driver instructions, **not wire packets**. Begin with the named members already joined and the indicated leases; map aliases to opaque IDs. `name:generation` identifies a holder, generation local to its seat. Use the turn number as this fixture’s decision revision; on a claim bind the replacement independently of that revision. The authority display changes on revoke, acknowledgment of a drain and claim, not on private choice arrival.

- `action(holder,key,choice,expected)` uses the original binding for that alias, including on stale attempts. The key aliases the returned submission. Bo’s retry, conflicting replay and extra action all use revision 1; Cy’s replacement action uses revision 2 even if Bo already committed. `acknowledge(key,outcome)` includes the game decision unless `commit(key)` already made it durable without a reply. `restart` discards volatile room state and connections, not the game checkpoint, keys, deadlines or current membership. Pause the game harness’s outcome response until the scripted acknowledgment. `disconnect(member)` is a transport loss inside grace. `resume(member,expected)` uses the last consumed cursor. `offer(seat,member,expected)` and `claim(member,seat,expected)` use the offer ID delivered to that member, expiring at turn end. `revoke(holder,expected)` fences that generation.
- `inspect(member,key,choice,status)` asserts the complete private intent or its absence. Every member, including Dee, sees the same public board; no peer gets any other intent, directed event, private submission or receipt. `resolve(turn,cell,L,R,winner)` asserts the common board after that cutoff. The `effects` list is the ordered game-side commit trace, never broadcast. Every `applied` appears once; matching duplicates do not add rows. A rejected old R attempt is absent. On finish keep the last controller labels as attribution, disable all inputs.
- Run each variant independently. The reverse-first-turn variant **replaces** the main rows with its own `steps`, using the same initial views. For turn-2 variants start after the ordinary first cutoff; compare only that turn’s effects. Commit `old` before revoke in one, deliver its `applied` acknowledgment at 3150 and reject the replacement choice: same cell, different author. In the other withhold the game response for the uncommitted `old` past 6000; R drains, the clock advances, then reconcile a fenced rejection. For the deadline case submit a first-turn push at exactly 3000, retaining its original deadline. For each timeout case commit only the indicated initial push (if any) and let all remaining deadlines pass.
