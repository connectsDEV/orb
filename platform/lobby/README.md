# Bagle lobby

`@bagle/lobby` is a private Node package for local matchmaking, room invites and ready checks. It gives a game author a waiting room and keeps seat assignment, actions and reconnects on the public `bagle/room/v2` interface. The bundled Beacon demo uses the original first-party nine-cell game harness. No provider, account, payment, signup or installation is needed.

## Baseline and launch

Use Node 26.13.1 or later. From the Orbit root:

```sh
# Before lobby integration: the original Beacon conformance replay, not a human join workflow.
node platform/room/beacon/replay.mjs docs/beacon-v2.json

# With lobby integration: print an ephemeral loopback URL and keep the terminal open.
node platform/lobby/local.mjs

# Deterministic public HTTP checks with Beacon and a structured-choice game through the real RoomClient.
node --test platform/lobby/lobby.test.mjs

# Open the printed URL in a browser; the page reports the late-delivery verdict.
node platform/lobby/browser-check.mjs
```

The pre-lobby Beacon runs the same lane, legal actions, three-second turns, hidden opposing intents and revocable generations. Its replay provisions peers in the driver using public room commands; it does not offer a ready room, match queue or an invitation for an unscripted human. Use the replay to compare the game rules and observations, not as a measured participant time or evidence of a human trial. For a time-to-player workflow comparison, separately time an equivalent manual integration with the public room primitives and record its actual edits; do not count “not available” as zero. Stop the lobby with Ctrl+C; by default rooms and credentials are kept in memory and do not survive shutdown.

### Exact integration edits

1. `demo.mjs` supplies the unchanged public `@bagle/room/beacon` fixture to `listenLobby`, identifies the two teams (`L` and `R`) and uses a `push` bot. It pauses Beacon's game clock until Start, then maps game deadlines back to the room clock. The game reports its own effects; the room verifies and reconciles them. No game rule or game store was replaced.
2. `ui/index.html` loads `ui/client.mjs` and `ui/style.css` from the same host; `ui/beacon.mjs` provides the game-specific lane and choices. The lobby browser client and style are exposed as `@bagle/lobby/client` and `@bagle/lobby/style.css` for another game page.
3. The demo opts into `legacyTurns: true` to preserve the Beacon view, action body, and optional `privateEvent`. For a custom game, use the default revision interface below. `local.mjs` wires the source checkout to `demo.mjs`; `consumer.mjs` runs the same integration through the packaged interfaces. Unused invitations and outstanding offers are canceled when the host changes.

### Rehearse with only the two private packages

From the repository root in PowerShell, unpack the two tarballs into a fresh temporary directory. No install scripts or public registry required. Keep the game page and adapter outside the packages.

```powershell
$work = Join-Path ([IO.Path]::GetTempPath()) ('beacon-lobby-' + [guid]::NewGuid())
foreach ($name in 'room','lobby') {
  $pkg = Join-Path $work "node_modules/@bagle/$name"
  New-Item -ItemType Directory -Force $pkg | Out-Null
  $archive = (npm pack "./platform/$name" --offline --ignore-scripts --pack-destination $work --json | ConvertFrom-Json).filename
  tar -xf (Join-Path $work $archive) -C $pkg --strip-components 1
}
New-Item -ItemType Directory "$work/ui" | Out-Null
Copy-Item platform/lobby/demo.mjs,platform/lobby/lobby.test.mjs $work
Copy-Item platform/lobby/ui/index.html,platform/lobby/ui/beacon.mjs "$work/ui"
Copy-Item platform/lobby/consumer.mjs "$work/local.mjs"
node --test "$work/lobby.test.mjs"
node "$work/local.mjs"
```

### Use your own game, with or without the DOM lobby

Use `@bagle/lobby@0.2.0` with `@bagle/room@0.2.0` (`bagle/room/v2`) on Node 26.13.1 or later. These are private packages. The lobby uses a real RoomClient for each member. DOM and headless callers use the same admission and session routes; a lobby bearer is not a RoomClient credential.

Given a public room binding exported as `definition` from `./game.mjs`, add this creator-owned entry point. This example has two console seats, finishes when `public.completed` reaches 2, and lets a bot select its first legal structured choice.

```js
// server.mjs
import { readFile } from 'node:fs/promises';
import { listenLobby } from '@bagle/lobby';
import { createRoomClient } from '@bagle/room';
import { createRoomHost, listenLoopback } from '@bagle/room/node';
import { definition } from './game.mjs';

const assets = new Map();
for (const [path, file, type] of [
  ['/', new URL('./public/index.html', import.meta.url), 'text/html'],
  ['/game.mjs', new URL('./public/game.mjs', import.meta.url), 'text/javascript'],
  ['/lobby.mjs', import.meta.resolve('@bagle/lobby/client'), 'text/javascript'],
  ['/lobby.css', import.meta.resolve('@bagle/lobby/style.css'), 'text/css'],
]) {
  assets.set(path, { type: `${type}; charset=utf-8`, body: await readFile(new URL(file)) });
}
const lobby = await listenLobby({
  room: { createRoomHost, listenLoopback, createRoomClient },
  definition, assets,
  seats: [{ id: 'north', team: 'N' }, { id: 'south', team: 'S' }],
  chooseBot: projection => projection.choices[0],
  isFinished: board => board.completed === 2,
});
console.log(lobby.url);
process.once('SIGINT', () => void lobby.close());
```

In `public/index.html`, add `<link rel="stylesheet" href="/lobby.css">` to the head, `<main id="lobby"></main>` for the lobby, and `<script type="module" src="/game.mjs"></script>` to the body. Add this renderer:

```js
// public/game.mjs
import { mountLobby } from '/lobby.mjs';

const unmount = mountLobby(document.querySelector('#lobby'), {
  mountGame(element, submit, signal) {
    const board = document.createElement('p');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Apply first available setting';
    element.append(board, button);
    let decision;
    button.addEventListener('click', () => {
      if (decision) void submit(decision);
    }, { signal });
    return view => {
      const game = view?.game;
      board.textContent = game ? `Completed: ${game.public.completed}` : 'Waiting to play';
      decision = view?.you.canAct && !view.busy && game?.choices?.length
        ? { choice: game.choices[0], revision: game.revision } : null;
      button.disabled = !decision;
    };
  },
});
// Call unmount() before replacing this screen.
```

`mountGame(element, submit, signal)` returns a renderer. It receives `null` outside a room or `{ game, phase, spectatorDelayMs, you, busy }`. A connected seat's game is `{ public, private, choices, revision, deadlineMs, events }`. `private` is the game's exact JSON value or `null`, and `choices` are the exact JSON values the game declared legal. `deadlineMs` is an absolute server deadline in epoch milliseconds or `null`. Use `you.canAct` and `busy` to enable controls, and submit the choice and revision from the same rendered decision; do not derive either from the public board. `submit` resolves to `{ submissionId, status }`, `{ error }` on refusal, or `undefined` if busy or unmounted. Unmount aborts in-flight browser requests and the supplied signal, and prevents late responses from rendering or delivering events. It does not undo a server command already accepted. Use the signal to stop any game-owned work.

The binding's `exchange` factory also receives `startedAt()` (epoch milliseconds or `null`) and `memberLabel(id)` (the public display name). Before Start, freeze the game's clock and expose no actionable decision. Use unique seat IDs. `chooseBot(projection, seat)` returns a choice from that bot's own projection or `undefined` to abstain. `isFinished(publicProjection)` defines completion. `assets` maps exact same-origin URL paths to `{ type, body }`; `body` may be a string or `Buffer`. `onRoomClose(scope)` optionally disposes a retired game; the creator must still dispose any remaining game resources at shutdown. The returned `{ url, close }` owns both loopback listeners.

Each item in `game.events` is `{ epoch, sequence, name, value }`, ordered as accepted by RoomClient. The lobby keeps the latest 128 declared game events for that member and seat generation, without coalescing repeated names. Like Room, it checks the private observation, revision, deadline and choices: a change clears the event window even if the seat generation stays the same. This is a bounded, repeated state window, not a durable queue: handle a cursor at most once per `you.id` and generation if producing a side effect. Foreign member, seat or generation events and room-control events do not enter this window. Spectators receive only delayed `game.public`. A replacement controller does not inherit the prior controller's events or receipts.

A `proposed` action is pending, not success. The lobby retries lookup, never submission, while unrelated seats keep playing. `state.you.receipt` identifies the latest reconciled submission ID, revision and terminal status for the connected authority. If the game emits events about an accepted effect, include its `submissionId` in the declared payload and correlate it with the action and receipt. An event alone is not confirmation or a payment record.
For uncertain replies, a structured caller may include a fresh `attemptId` from `crypto.randomUUID()` alongside `revision` and `choice`. It is the Room idempotency key and appears only on that controller's matching receipt. Never associate an unknown attempt by revision alone. `pending_effect` blocks the new attempt; it is not a proposal.

To use the same lobby headlessly, execute the admission and ready/start commands below. The public console test submits `{"choice":{"task":"calibrate","setting":4},"revision":1}` and observes one applied submission. After the decision advances, replaying that body returns `409 {"error":"stale"}` rather than a second effect. The local run uses no paid services or external dependencies. The consumer files to add or edit are the entry point, same-origin page assets, and renderer above; the binding and game rules remain creator code. Record setup duration and browser acceptance from the independent consumer run, not the fixture. Loopback only, in-memory sessions and bounded event history are not a hosted deployment or guaranteed event delivery.

### Keep a local lobby across process replacement

Without storage, `listenLobby` still runs in memory. To opt in, create a private directory on a local disk and add one option to the server integration above:

```diff
 const lobby = await listenLobby({
+  storageDirectory: process.env.BAGLE_LOBBY_STORAGE,
```

Set `BAGLE_LOBBY_STORAGE` to that directory before starting the server; the Beacon demo (`node platform/lobby/local.mjs`) reads that variable too. Use one writer and the same game binding, seats and lobby policy when reopening it. Keep the lobby database, Room database and its fingerprint sidecar, and the game's own files together. The directory is sensitive: it includes recoverable session credentials and game state. Restrict it to the trusted operator; do not serve it as assets, check it into source control or copy it into diagnostics.

The game's `definition.exchange({ scope, startedAt, … })` factory must reopen its own durable state by `scope.roomId` on each call, including the original game clock seed if it uses one. Implement the Room binding's `checkpoint` and `restore` operations and durably journal game changes, fences and submission outcomes before acknowledging them. Restore the identified Room cut while retaining later durable game effects for `lookup`; do not create a fresh game or replay a choice to reconstruct state. The [Beacon example](demo.mjs) opens one game store per room and reloads its clock seed. The lobby will not start serving a saved room that its Room or game binding cannot restore.

On replacement, connect to the **newly printed loopback URL**, send the original bearer using `Authorization`, and read `/api/state`. If the member had disconnected and is still in grace, `POST /api/resume` with `{}` returns the same member and seat generation. The restart does not renew idle or grace deadlines. A browser's old-origin tab storage does not move to a new port; for this local recipe use a trusted headless client that retains the bearer privately. A still-valid invite code may be entered at the new URL; the old link's URL does not redirect.

A committed admission retried with the original attempt and normalized fields returns the same bearer and member. A fresh attempt cannot reuse a consumed code. An interrupted or failed Room admission that was reserved but never published returns `409 {"error":"admission_failed"}` rather than admitting again. Start a new attempt with a fresh invitation if one is required. Expired invitations, stale offers, and expired or revoked members do not recover. Game projections are read from the reopened game; the old carrier's private event window and the in-memory inspection timeline are not replayed.

An interrupted action is reconciled through the original submission and the game's lookup operation, never by resending a choice. A seat can remain pending if lookup is temporarily unavailable; later polls can return its original receipt. Beacon does not delay a live effect for its receipt lookup. A proposal interrupted before the game committed its effect is settled by Beacon's rules and can be rejected if the decision deadline passed.

Verify with `node --test --test-name-pattern "process loss|restored party|crashes during|process replacement|live durable Beacon" platform/lobby/lobby.test.mjs`. The tests use disposable local stores, real replacement Node processes, and public HTTP calls. They cover failures before and after Beacon commits an effect, delayed lookup during live play, directed visibility, grace and revocation, duplicate/stale admission, and party membership. This is one local writer, not hosted failover, cross-device admission, or a browser session migration.

### Lobby and seat policy

A player opts in by selecting public matching or creating a public room. Matching uses the oldest public waiting room with a free player seat. Private rooms never enter that queue. A host can invite a player into a waiting room or invite a spectator. A fragment link and the typed code are the same one-use admission: the issued code is consumed when it is exchanged for one short-lived, principal-bound room admission. A full room does not consume an unused code. Neither code nor link contains a bearer, member ID, authority generation or payment. Joining reserves a team position but cannot acquire game authority until the host starts with every human player connected and ready. Empty positions get bots at Start. Spectators can watch without readying. Host nomination plus the spectator's explicit acceptance is required to take an empty or bot seat; it never displaces a present human. Kicks and departures revoke through public room operations before anyone else can claim the seat. Beacon still applies at most one action per seat per turn, so an action recorded before a replacement remains in that turn and is not transferred as the replacement's private intent.

The lobby host is a human player, not the game authority or creator/operator. Ordinarily, on host disconnect or leave, the oldest connected player becomes host; if none are connected, there is no host until a human player connects. The old host's return does not undo succession. A founding party's room reserves its leader's host role through reconnect grace as described below. Disconnect reserves a member and seat for 15 seconds; Resume uses the same bearer and public room cursor. Reload continues the existing bearer in that tab and does not ask for a new admission. Inactivity (60 seconds without a lobby request) also enters grace. Kicked, departed or expired members cannot resume. Spectators see historical public samples, including delayed phase and finish (2 seconds by default), with no private projection, choice, submission or authoritative live board in the payload. The public room roster and moderation remain current, independent of that game projection.

A refused seat claim leaves the lobby waiting, revokes any seats granted by that Start, and removes bots added by that Start. If an action remains proposed, the lobby checks the original submission until it has a terminal outcome instead of sending the action again. A draining seat cannot be taken while that outcome is pending. Unaccepted spectator offers disappear with the delayed finish, not the live finish.

### Play as a party and rematch

Use private `@bagle/lobby@0.2.0` and `@bagle/room@0.2.0` from the candidate source, Node 26.13.1 or later, and a browser with modules, `fetch`, `sessionStorage` and Web Crypto on the loopback origin. The built-in `mountLobby` in the integration above already shows party controls. No game or page edits are required when upgrading that integration. For a four-person social group with your own DOM UI, the exact optional creator edits to the example above are:

```diff
--- server.mjs
+++ server.mjs
@@
   definition, assets,
   seats: [{ id: 'north', team: 'N' }, { id: 'south', team: 'S' }],
+  partyCapacity: 4,
   chooseBot: projection => projection.choices[0],
```

`partyCapacity` limits the pre-match group, not the game room. It defaults to the larger of 8 and the number of configured game seats. Here four people can gather, but three or more cannot enter the two-seat game. For a custom/headless client, this exact additional code uses the same server and leaves the game binding unchanged:

```js
import { createLobbyClient, partyInviteQr } from '/lobby.mjs';

const { request } = createLobbyClient();
// Use the same 32-byte attempt and recovery rules as ordinary admissions.
const { session, state } = await request('party-create', { name, attempt });
const { invite } = await request('party-invite', {}, { session });
const svg = partyInviteQr(invite.link); // render locally; no network request
// Give your friend only invite.link, invite.code or the SVG, never session.
// The friend calls party-join with their own name and attempt.
const allocation = await request('party-match', { optIn: true }, { session });
// Use allocation.state.room.id as roomId on room commands.
// A friend observes allocation by polling GET state with their own session.
```

Joining a party is consent to group for public play, not consent to start a game. Before allocating, the leader must opt in to a public match; all party members must be connected. The lobby uses the oldest public waiting room with enough empty seats, or creates a new public waiting room. It never tries a private room. If the group exceeds room capacity or the game refuses a member, no part of the party is allocated, and the leader may retry once the cause is resolved. There is no background queue, fill timer or automatic retry. A successful allocation seals party invitations; room invites still have their own policy. Room members outside the party do not join it and are not carried into a rematch.

The party leader and the room host are separate. Initial party creation names its creator as leader. Only that connected leader can explicitly transfer to another connected party member; transfer cancels unused party invites. A party-created room starts with the party leader as host and follows explicit party transfers. It reserves that host role through reconnect grace; if the host leaves or expires, ordinary room succession resumes. Joining an existing public room does not take over its host, but any connected player can succeed as room host without becoming party leader. The leader must transfer before leaving a party with other members; if the leader expires, no party successor is elected. Remaining members can leave and form a new party. Removal from the room also ends that member's party session. Allocation and rematch do not reset any other member's inactivity deadline.

Only the leader can request rematch, after the current game has finished and settled its previous actions. Rematch creates a new room and new game membership for the connected party, but carries no readiness, action history, private state, bot, spectator or seat authority. It does not change the party leader. Players must mark ready again and the host starts explicitly. The old room's spectators keep their delayed view, including any unexpired offers until they see the finish. An offer cannot be accepted after the live finish. Room commands with a party bearer must include `X-Bagle-Room: <roomId>` (including `party-rematch`), so a command for the old room cannot cross into the new one; `createLobbyClient` takes `{ session, roomId }` for these commands. `mountGame` receives `roomId` in the rendered view so a custom renderer can clear its local selections when the room changes.

**Loopback trial.** Start `node platform/lobby/local.mjs`. In two isolated browser contexts on the same device, enter Ada and choose **Create party**, then **Invite friend**. Show the local QR and copy or open its one-time fragment link in the second context. Alternatively type the code and check **This is a party invite**. Join as Bo, transfer leadership to Bo, opt in from Bo's context, and choose **Find public match together**. Both contexts should show the same public room. Ready both, start from Bo's context, and play Beacon (choose **Push** each turn on one side and **Hold** on the other until the match completes). Bo requests **Rematch as party**; both contexts should see a fresh waiting room with neither ready. Try reusing the invitation in a fresh context: expect `409 invite_used`. For the capacity refusal, create a new party with three connected members; expect `409 full` and all three still in the party with no room. The deterministic public HTTP tests additionally cover refusal by the game during the second staged admission.

**Evidence limits.** The creator diff above is configuration only; the built-in UI path adds no manual source changes and no dependencies. No paid service is used (cost $0). Record actual setup and trial durations, the exact candidate and browser version, the one-room/fresh-room observations and refusal codes when running the recipe; the scripted recipe does not claim a measured human setup time. Links and QR codes embed `127.0.0.1` and are not a cross-device or hosted invitation. A local QR reader may decode the image, but a phone that opens it would reach its own loopback, not this game. The in-memory party and room state vanish on shutdown.

### Same-origin HTTP interface

Use the exact printed origin. JSON POST requests require `Content-Type: application/json`; authenticated requests set `Authorization: Bearer <session>`. `GET /api/state` returns `{ state }`, or `{ state: { room: null, you: null } }` without a bearer. The room contains `members`, `seats`, `phase`, `hostId` and `game`; when present, `game.public` is the safe projection and `game.private` belongs only to the requesting seat. Spectators receive `game: null` until delayed play is available. `you` includes `canStart`, `canAct`, `promotion`, `graceUntil` and the caller's current `generation` or `null`.

Before sending `create`, `match` or `join`, generate an `attempt` from 32 cryptographically random bytes encoded as unpadded base64url (43 characters), and save it with the request in the issuing tab. If the first reply is lost, retry the same command and normalized fields with the same attempt. The lobby returns the original session and current state, even if a join code has since been used or expired; it does not match or admit again. Names are trimmed and codes are trimmed and uppercased. Changed inputs return `409 conflict`; an expired or revoked member returns `401 expired` or `401 revoked`, not another membership. Once the response is saved, discard the attempt from the tab and use the normal bearer and Resume. The attempt is session recovery material, not an invitation. Never put it in links or logs or share it with another participant. Recovery exists only for the life of the running local lobby.

| POST path under `/api/` | Body | Meaning |
| --- | --- | --- |
| `create` | `{name, visibility, attempt}` | Create a `private` or `public` waiting room; return `{state, session}`. |
| `match` | `{name, optIn: true, attempt}` | Find or create a public waiting room; return `{state, session}`. |
| `join` | `{name, code, attempt}` | Exchange the room code for admission; return `{state, session}`. |
| `party-create` | `{name, attempt}` | Form a party before entering a room; return `{state, session}`. |
| `party-join` | `{name, code, attempt}` | Consume a party invitation; return `{state, session}`. |
| `party-invite` | `{}` | Leader issues an invite before allocation; return `{state, invite: {code, link, expiresAt}}`. The link uses `#party=…`; `partyInviteQr(link)` renders it without a service. |
| `party-transfer` | `{memberId}` | Leader transfers to a connected party member identified by `state.party.members[].id`. |
| `party-match` | `{optIn: true}` | Allocate all connected party members together in one public waiting room or refuse the entire allocation. |
| `party-rematch` | `{}` | Leader starts a fresh public waiting room after the party's current game has finished. Requires `X-Bagle-Room` for the finished room. |
| `invite` | `{role}` | Host issues a `player` or `spectator` invite; return `{state, invite: {code, link, expiresAt, role}}`. |
| `ready` | `{ready}` | Set own ready flag (`true` or `false`) in the waiting room. |
| `start` | `{}` | Ready check and bot fill, then start the game. |
| `action` | `{choice, revision}` | Submit the selected JSON choice at the displayed RoomClient revision and the authenticated seat generation; return `{state, action}` with the room's submission ID and status. The legacy Beacon listener uses `{choice, turn}` instead. |
| `disconnect`, `resume`, `leave` | `{}` | Drop the carrier within grace, return with a new carrier, or end membership. |
| `kick` | `{memberId}` | Host removes another human member and fences any authority. |
| `promote` | `{memberId}` | Host nominates a spectator; the same spectator calls with their own ID to accept. |

Other successful calls return `{state}`. A party session uses the same bearer across allocation and rematch and adds `state.party` (`id`, `leaderId`, `youId`, `capacity`, `connected`, `members`). Before allocation, `state.room` and `state.you` are `null`. Party member IDs stay stable when room member IDs change. `party-create` and `party-join` use the same admission-attempt recovery rules as ordinary admission. `state`, `disconnect`, `resume` and `leave` apply to the party session both before and after placement without a room header.

POST bodies are limited to 4096 bytes, including the action envelope. Only structured actions carrying a valid `attemptId` get 51 additional bytes for that field. Errors return `{error}` with a stable code, e.g. `full`, `invite_used`, `invite_expired`, `leader_transfer_required`, `not_ready`, `stale`, `revoked` or `expired`. Invalidating a session is an HTTP 401; a stale decision or full seat is not a sign-out. Never log or copy a bearer into invite material, transcripts, or URLs.

## Consented private trial

Use two people and a third consenting spectator on separate browser profiles or isolated contexts on the same workstation. Share only the fragment link or code with its intended recipient. The host serves both browser assets and HTTP on `127.0.0.1` only. This cannot reach a second physical device; cross-device transport, hosted availability and independent acceptance are not established by this local exercise. Do not change the bind address, install a proxy, or use an external QR provider for this trial.

1. Start a timer before opening the printed URL; create a private room as Ada. Invite Bo into the other seat. Stop the join timer when both profiles show Bo on team R. The third profile uses a separate spectator invite; it should not occupy a team. Try the first link again in a fresh context and confirm it is denied. For the last-seat race, use a new room with two valid player invitations and submit them concurrently: exactly one gets the seat. Test an invite after its displayed expiry; it must not admit.
2. Confirm Start is unavailable until both players ready. Start and make a move from each player; inspect each profile before the turn resolves: only its own intention is visible. The spectator must not get the live turn or terminal state ahead of the configured delay and must never get choices or either intention. Capture safe observations rather than bearer, invite or raw response credentials.
3. Disconnect and Resume Bo within grace, recording the elapsed time, same member/seat/generation and unchanged roster size. Kick Bo; a stale move and Resume from that context must be denied. Nominate the spectator and have them Accept; their member ID stays the same, their new seat generation advances, and they can act without seeing Bo's intent. Have Ada leave and verify the remaining player becomes host. Use a separate room to test a return at or after grace expiry, which must not recover the old seat.
4. Open separate fresh profiles for public matchmaking: both deliberately opt in and land together; a private waiting room must remain undiscoverable. Run one more room with only a ready host. Start, hold the human side, and observe the bot fill R and move the beacon right. Ordinary play needs no wallet or paid service.

Record the pinned revision, commands, OS and Node version, consent, baseline and exact edits, elapsed setup-to-second-player and reconnect times (seconds, per attempt), observed member/seat changes, delay and denial outcomes, corrections, and remaining game-specific work. No measurements, participant verdict, owner acceptance or managed-runtime claim are inferred from automation. The later owner should repeat the consented run and record their verdict separately against the same candidate and known limitations.
