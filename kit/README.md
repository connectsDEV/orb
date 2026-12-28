# Bagle Game Kit

Give a guest one bot decision. The game keeps its rules, clock and final say. A room invite joins a running session; it grants no payment rights.

## Run Night Council

From the source root with Node 26.13.1 and npm 12.2.3:

```sh
npm ci --prefix kit --ignore-scripts --no-audit --no-fund
node kit/demo.mjs
```

Open http://127.0.0.1:48373/ and start a free council. Invite a guest, open the link in another tab on **this computer**, then open the guest ballot. Seat 1 can cast one ballot. Five other seats use fixed local policies. You vote last as Seat 4. A unique non-Skip leader wins; ties and a leading Skip leave the position vacant. No account, model, wallet or blockchain toolchain required.

## Attach one decision

Mount `createKit()` from `@bagle/game-kit/server` on a loopback Node HTTP server. Give `await kit.handle(req, res)` first refusal, serve only reviewed static files when it returns false, and call `kit.close()` on shutdown. The kit serves `/bagle/client.mjs`; bundled apps can import `@bagle/game-kit/client` instead. See `examples/council/game.mjs` for the game side.

```js
import { createRoom } from '/bagle/client.mjs';
const room = await createRoom({ gameId: 'council', rules: 'plurality-7-v1' });
const lease = await room.offer({ seat: 1, controller: 'guest' });
// Share lease.invite privately. Start the deadline at the decision, not at invitation.
const view = game.readSeat(1);
const proposal = await room.decide({ ...view, lease, ttlMs: 20_000 });
if (proposal) {
  const accepted = game.tryApply(proposal);
  await room.acknowledge(proposal.submissionId, accepted);
}
```

Pass only public strings in `observations` and legal `choices` (`seat-1` through `seat-7`, excluding self, or `skip`). Never pass the game object or a raw log. A policy lease takes `policy: { decide(view, signal) { … } }` and receives the same view. Accept only live, matching proposals. If no proposal arrives, the game may explicitly fall back. An uncertain effect is different: reconcile `room.pending(lease)` with the game's applied submission ID, never play it again. Revoke with `room.revoke(lease)`; close the room for a rematch.

On the guest page, `joinSeat({ invite: location.hash })` consumes the fragment and removes it from the address bar. Poll `guest.view()` every 500 ms. Call `guest.propose(view, choiceId)` once, then wait for the game's acknowledgment. Refresh a stale view instead of resending. Protect the invite like a password. Loopback tabs demonstrate separate controllers, not internet hosting or isolation from a hostile machine owner.

## Optional local proof

From `kit/prover` with Go 1.25.7, run `go test -mod=readonly ./...` and `go build -mod=readonly -o ../../artifacts/verdict-prover.exe .` (omit `.exe` outside Windows). Restart the demo with the matching `kit/parameters/plurality-7-v1` files. A local proof is **not** a Stellar pre-lock or a payment.

Use the checked-in demo parameters. Only to make a different verifier, run `artifacts/verdict-prover.exe setup <new-directory>` from the root. Setup uses fresh randomness; a new key cannot validate an old run. This single-developer setup and the circuit are unaudited. The host sees the ballots. Public verification checks seven legal openings and one exact tally, not the deal, voter identities, when anyone chose or the host’s honesty before commitment. The original host may still reveal votes in its private recap. Do not publish recaps, invites, seeds or logs.

Original kit code: MIT, see `LICENSE`. Third-party components retain their own terms; in particular, snarkjs is GPL-3.0. The package is private. No public service or publication is implied.
