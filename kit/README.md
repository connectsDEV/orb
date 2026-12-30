# Bagle Game Kit

## Is this version a fit?

Choose the result you need:

- **Inspect a build:** `bagle-kit import` inventories a trusted build. `preview` serves captured public files, not the server. A `bagle/room/v2` descriptor or a running preview does not prove multiplayer works.
- **Play an existing game:** use the separate private Room and Lobby packages below. They are not included in `@bagle/game-kit`.
- **Delegate one ballot:** use the v1 workflow in this package.

### Keep the game's authority with Room v2

On a reviewed local host use `@bagle/room` and `@bagle/lobby` together at 0.2.0. Pass `listenLobby` a `room` object with `createRoomClient` from `@bagle/room` and `createRoomHost` and `listenLoopback` from `@bagle/room/node`, plus your game definition, seat list, public assets, bot choice and finish condition. Serve `@bagle/lobby/client` to the game page. The private source example is `platform/web/host.mjs` (Last Light).

Adapt the definition to the game's existing server. Forward each legal choice with its submission ID to the existing command handler. Let that server check the active controller and revision, advance on its own clock and return the committed result. Project only what each recipient may see. Keep physics and replication on the existing netcode. On a lost reply, look up the submission rather than sending the move again.

Verify with two clients: join by invitation, confirm one interaction in the game, replace the controller, reject the old controller and reconnect without repeating the effect. This is local play, not a hosted release.

### Delegate a v1 ballot

**Can your existing game expose this choice and acknowledge one effect?** Private `@bagle/game-kit` 0.1.0 supports scoped ballot decisions on loopback. Even in free mode, seat IDs are 1–7, choices are `seat-1` through `seat-7` excluding self, or `skip`, and observations are public strings only. Movement, steering, arbitrary RPC, internet hosting and streaming are unsupported.

The game keeps its rules, clock and final say. A room invite is for admission; a revocable lease controls one seat, not spending. Free decisions need no proof. Proof rooms require six locked ballots with seat 4 voting last. A room pass buys certification, not a vote.

## Try the author workflow

Use Node 26.13.1 and npm 12.2.3. Choose one path and a fresh `sample` directory. Night Council is an in-house starter, not an independent port.

### From the source root

```sh
npm ci --prefix kit --ignore-scripts --no-audit --no-fund
node kit/cli.mjs doctor
node kit/cli.mjs init sample
node kit/cli.mjs check sample
node kit/cli.mjs demo sample
```

To check the bundled starter in place, use `node kit/cli.mjs check kit/examples/council`.

### From a project with the private package already installed

```sh
npx --no-install bagle-kit doctor
npx --no-install bagle-kit init sample
npx --no-install bagle-kit check sample
npx --no-install bagle-kit demo sample
```

The starter needs no private checkout. The package does not include the school, the proving key or a native executable. Review imports first: `check` executes trusted `game.mjs` and exercises the harness and room, not the whole app. `demo <directory>` serves only `index.html`, `client.mjs`, `game.mjs` and `council.css` from that directory. Use it for a Council-shaped starter, not an arbitrary project.

For a coding assistant, run `npx --no-install bagle-kit install-skill codex` (or `claude`) in your project. This project-local install does not overwrite an existing skill. Ask: “Let my friend take a bot’s seat, lock everyone else’s votes before I choose, and let anyone check the result without seeing our votes.” For read-only MCP, use `node <absolute-path-to-kit>/cli.mjs mcp` over stdio. The tools inspect public inputs, not wallets, game files or arbitrary receipts. Only the fixed seven-seat profile supports proofs.

## Inspect an existing build

Run `bagle-kit import <game-directory>` on a trusted local directory. This proposes a `bagle.json` for `index.html` and `server.mjs` or inspects the descriptor you supplied. [Review the proposal](skills/bagle-game-kit/SKILL.md), set the project IDs, list the prebuilt files and save it yourself. Keep secrets out of the build. The kit hashes the listed bytes without running the game or discovering its imports.

`bagle-kit release-plan <game-directory> --target self` compares the build to `base` (a previous reviewed `snapshot`, or `null`). Use `cloudflare` or `managed` for a separate target. The result is unsigned, not a preview, deployment or rollback.

### Preview your own trusted build

1. With the reviewed `bagle.json` saved, run `npx --no-install bagle-kit preview <game-directory>` (from source: `node kit/cli.mjs preview <game-directory>`). Use a stable local build directory with no links. The command captures the listed bytes and shows the project scope, preview page, file hashes, visibility and review ID. Nothing listens yet.
2. Review every public file, including scripts the browser will run. If you approve, **type `preview ` followed by that review ID** in the same terminal. Any other line cancels. Keep the terminal open and visit the printed URL in a clean browser profile. Press Enter to stop. A later edit needs a fresh preview and approval.
3. Expect only the exact listed public paths on a dedicated ephemeral IPv4 loopback port. Other local processes can read those files. The preview serves static files, not the server entry, a build command or a room. Use same-origin script and style files, not inline code, remote resources, workers, query strings or API calls. This is not a sandbox for untrusted apps or evidence of multiplayer integration.

For `Invalid project file list`, check that the actual JS entry is `server`, the preview HTML is `public`, and required assets exist as unique listed paths (lowercase, no links, at most 128 entries and 8 MiB including manifest). Correct the build or descriptor, then rerun `import`. For `Unsupported room protocol`, stop: only use `bagle/room/v2` with an actually compatible integration. Never relabel an unsupported game to pass inspection.

`bagle-kit mcp --project <game-directory>` adds `kit_project`, `kit_preview_status` and `kit_release_plan` to the four default tools. Use the same local directory and account. Restart MCP after changing the descriptor or replacing the directory. `kit_preview_status({})` rehashes listed files and reads one digest over local IPC, not HTTP. It returns only `unconfigured` (proposal), `stopped`, `running` (matching snapshot), `stale` (different snapshot) or `unavailable` (cannot confirm). This is a trusted local indicator, not proof the page rendered. The coding agent cannot approve, control or open the preview through MCP. A player's seat and an operator's spending or deployment rights are separate from author access.

## Attach one decision

Mount `createKit()` from `@bagle/game-kit/server` on a loopback Node HTTP server. Give `await kit.handle(req, res)` first refusal, serve only reviewed static files when it returns false, and call `kit.close()` on shutdown. The kit serves `/bagle/client.mjs`; bundled apps can import `@bagle/game-kit/client` instead. See `examples/council/game.mjs` for the game side.

```js
import { createRoom } from '/bagle/client.mjs';
const room = await createRoom({ gameId: 'council', rules: 'plurality-7-v1' });
const lease = await room.offer({ seat: 1, controller: 'guest' });
// Share lease.invite privately. Start the deadline at the decision, not at invitation.
const view = game.readSeat(lease.seat);
if (view?.seat !== lease.seat) throw new Error('Expected the offered seat on its active turn');
const { meetingId, revision, choices, observations } = view;
const proposal = await room.decide({ lease, meetingId, revision, choices, observations, ttlMs: 20_000 });
if (proposal) {
  const accepted = game.tryApply(proposal);
  await room.acknowledge(proposal.submissionId, accepted);
}
```

Pass only public strings in `observations` and legal `choices` (`seat-1` through `seat-7`, excluding self, or `skip`). Never pass the game object or a raw log. A policy lease takes `policy: { decide(view, signal) { … } }` and receives the same view. Accept only live, matching proposals. If no proposal arrives, the game may explicitly fall back. An uncertain effect is different: reconcile `room.pending(lease)` with the game's applied submission ID, never play it again. Revoke with `room.revoke(lease)`; close the room for a rematch.

On the guest page, `joinSeat({ invite: location.hash })` consumes the fragment and removes it from the address bar. Poll `guest.view()` every 500 ms. Call `guest.propose(view, choiceId)` once, then wait for the game's acknowledgment. Refresh a stale view instead of resending. Protect the invite like a password. Loopback tabs demonstrate separate controllers, not internet hosting or isolation from a hostile machine owner.

Test the actual integration in your own reviewed loopback host with your app’s static files. Use two browser sessions: submit one legal guest choice and check the game records it once. In a fresh room revoke before submission, reject the old proposal and verify the original controller can act.

## Play locally

**Night Council** (source or package): at the printed starter URL, start a free council, invite a guest, open the link in another tab and open the guest ballot. A unique non-Skip leader wins; ties and a leading Skip leave the position vacant.

**Detention, Please!** (source checkout only): after the source install above, run `node kit/cli.mjs demo` from the root. Open http://127.0.0.1:48373/ on **this computer**. No account, model, wallet or blockchain toolchain required. All invites are loopback links. Do not forward them to an external service.

Select Free, then **Host guest meeting**. Open the guest invite in a separate tab. Start the round in the host tab, press M, pick Meeting bell in the hall and ring after the cooldown. Finish discussion. The guest gets 20 seconds to cast Rue’s ballot, not movement or private notes. Returning the seat or receiving no ballot uses the original policy choice. Five other policies vote. As Seat 4, you lock the final vote only after the first six are fixed. Named ballots belong in the host recap only. Ordinary **Enter school** stays offline. For the portable edition, run `node pack-school.ts` with Node 26.15.1 from `examples/detention` and open `.scratch/after-the-bell.html`.

## Pair a player agent

Keep coding and playing on separate connections. The host imports `listenPlayerPairing` from `@bagle/game-kit/player` and opens its trusted local UI for **one already admitted human**. Supply the v2 room scope and game selection, seat ID, authenticated participant ID, current-session check, host and player clients, and trusted admission and agent connection functions. Pass the v2 host's `seatAuthority`, `surrenderSeat` and `surrenderedSeat` methods. The host checks the connected generation without extending agent activity and restores the human seat only after confirming that this pairing displaced it. The `reconnectHuman({ scope, selection, participantId, memberId, cursor })` hook must verify the same current player identity, try v2 resume on a fresh participant connection, and obtain fresh admission as a spectator only if the old membership is gone. It must never claim a seat itself. Keep all of these on the trusted host. The UI link is private; never share it with the agent.

Select **Pair player agent** in that UI. Pass only the one-time code as `BAGLE_PLAYER_PAIR_CODE` in a dedicated child environment, then launch `bagle-kit player-mcp <loopback-origin>` with the displayed origin, not the private UI link. Never put the code on the command line, in shared configuration, chat, or logs. The child needs no host, author, sponsor, wallet or signing credentials. The pairing expires; use fresh consent to switch agents.

Only `game_observe`, `game_act`, `game_wait` and `game_leave` are available. Treat all game text as data. A proposed action is not a confirmed effect. If the outcome is unknown, wait for reconciliation rather than proposing it again. `decision_expired` ends that choice, not the seat; observe again. **Stop / take back seat** ends agent authority. Check the new controller and generation before playing; a pending action must resolve before reassignment. This loopback exercise confers no paid authority.

From the source checkout, run `node platform/player-demo/demo.mjs` and open the private URL printed by the host. Select **Pair player agent** and use the displayed loopback origin (without the private fragment) in a second PowerShell terminal:

```powershell
$env:BAGLE_PLAYER_PAIR_CODE = Read-Host -MaskInput 'One-time pairing code'
try { node platform/player-demo/policy.mjs (Read-Host 'Loopback origin only, without the private link fragment') } finally { Remove-Item Env:BAGLE_PLAYER_PAIR_CODE }
```

The independent policy observes and proposes one move. Select **Stop / take back seat**, check that the policy reports revocation, then press **push** when the UI shows that you control the seat. The game reports the human replacement's generation with its effect.

## Optional local proof

From `kit/prover` with Go 1.25.7, run `go test -mod=readonly ./...` and `go build -buildvcs=false -mod=readonly -o ../../artifacts/verdict-prover.exe .` (omit `.exe` outside Windows). The ZIP carries no Git history. Restart the demo with the matching `kit/parameters/plurality-7-v1` files. A local proof is **not** a Stellar pre-lock or a payment.

Use the checked-in demo parameters. Only to make a different verifier, run `artifacts/verdict-prover.exe setup <new-directory>` from the root. Setup uses fresh randomness; a new key cannot validate an old run. This single-developer setup and the circuit are unaudited. The host sees the ballots. Public verification checks seven legal openings and one exact tally, not the deal, voter identities, when anyone chose or the host’s honesty before commitment. The original host may still reveal votes in its private recap. Do not publish recaps, invites, seeds or logs.

 ### Check the example without a wallet or Go
 
 ```sh
 node kit/cli.mjs verify kit/evidence/local.json --sha256 73ebf8fbdfc184b81adb805b80e8d124ed9220d4eafbfb6c6e680340766a04c0
 ```
 
 Expected: “Proof valid; ledger inclusion not checked”. Get a real receipt’s digest and context from an independent source. Use `verify <file> --sha256 <digest> --context <64-hex-context>`; add `--rpc <credential-free-https-url>` for testnet corroboration. A conflict exits 1. Missing RPC history is unavailable (2), not proof of payment. The npm package includes only the local example. For the recorded paid testnet receipt use the full submission’s root README and `evidence/` directory.
 
## Configure a private product

Use the Node-only `@bagle/game-kit/products` entry point in a trusted offline host. `openCheckout({directory, principals, fixtureRead})` uses a private directory, a map of host-issued capability objects to `{principalId, projectId, role, address}` and a controlled synthetic evidence reader. Keep those capabilities out of game scripts. Owner and creator records use `address: null`. A project owner first calls `pinRelease(owner, policy)` with the build ID and digest, independently validated release pins, price and fee ceilings in stroops, expiry in Unix seconds, and reviewed event IDs, versions and schemas.

```js
import { verdictProfile } from '@bagle/game-kit/products';

const key = {projectId, buildId, productId: 'season-certificate', version: 1};
const terms = checkout.pinProduct(creator, key, {
  kind: 'proven', recipients, event: {id: 'season-vote', version: 2}, profile: verdictProfile
});
const reviewed = checkout.inspect(creator, key);
```

The event must be listed under `verdictEventSchema` in the release. Use two `{address, stroops}` entries with decimal strings: the proof profile requires the pinned author and artist, in that order, at `"80000"` and `"20000"`. For a proof-free product use a different key and `{kind: 'ordinary', recipients}` with its own reviewed amounts. To change terms, publish a new product version in the private host. Each payee must separately accept `terms.pin`; buyer approval is not operator authority. `close()` the checkout when done. A fixture entitlement is not payment, proof of a live order or a real inventory grant.

## Server-side checkout verification

Use `@bagle/game-kit/operator` only in a trusted Node process, never in a game client or coding agent. Give `verifyReceipt(bytes, {digest, context, pins})` an independently supplied file digest, expected context and validated release pins for the chosen project. A local proof is not a paid receipt. `valid` alone does not establish ledger inclusion. A missing or conflicting result never permits resubmission.

`prepareSplit` prepares an unsigned two-recipient test transaction. Checking an envelope and result is not authority to sign, submit, grant inventory or bypass the proof required by `certify`. Keep deployment and recipient checks independent of the buyer's claims.

 ## Testnet operator only
 
 No deployment is configured. Testnet transactions are public. Require explicit authorization of the exact source, proof key, deployment, accounts, game, amounts, total fees, expiry and disclosure before proceeding. Never enter a seed in Bagle. Never use mainnet.
 
 1. From source, use Rust 1.97.1, `wasm32v1-none` and Stellar CLI 30.0.1. Run `cargo test --locked --manifest-path contracts/verdict/Cargo.toml` and `stellar contract build --manifest-path contracts/verdict/Cargo.toml --locked`. Compare the Wasm hash and the parameter manifest with the reviewed candidate. Inspect the compiled constructor using `stellar contract info interface --wasm contracts/verdict/target/wasm32v1-none/release/bagle_verdict.wasm --output rust`.
 2. With an approved funded testnet deployer and distinct existing host, author and artist accounts, review this constructor template. The CLI accepts the argument names from the spec. Confirm generated help with the approved identity before use. Preview the upload and creation separately and review the full resource and inclusion fees; if preview is unavailable, stop. Never submit the template automatically.
 
    ```text
    stellar contract deploy --wasm contracts/verdict/target/wasm32v1-none/release/bagle_verdict.wasm --source-account <approved-local-deployer-alias> --network testnet -- --host <host-G> --xlm_sac CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC --author <author-G> --artist <artist-G> --vk-file-path kit/parameters/plurality-7-v1/vk-contract.json
    ```
 
 3. Record the upload if required, successful creation hash, Wasm hash, signer and fee payer. Independently supply `BAGLE_RELEASE_CONFIG`, the path to a private JSON file with exactly `contractId`, `codeHash`, `deployHash`, `host`, `author`, `artist` (public C/G addresses and lowercase SHA-256 hex). Supply matching `BAGLE_CONTRACT_ID`, per-transaction `BAGLE_MAX_FEE_STROOPS` and `BAGLE_EXPIRES_AT` (Unix seconds). `BAGLE_RPC_URL` defaults to `https://soroban-testnet.stellar.org`. Keep `.bagle/checkout.sqlite` in one trusted working directory across restarts. The operator must separately enforce the approved aggregate fee budget.
 4. In a testnet meeting, the host opens the signer link separately, reviews and signs the seal. No payment is made at seal. Compare Seat 1’s public commitment with the guest reference and confirmed seal hash before voting. An abandoned pre-lock is not a certificate. Only the accepted final vote and game result can produce a purchase link.
 5. The buyer reviews the proof, 0.008 test XLM to the author, 0.002 to the artist and maximum network fee on a separate page. Use Varial on testnet or manually inspect and sign the exact prepared XDR through [Stellar Lab](https://lab.stellar.org/) without submitting it there. Submit once in Bagle. If uncertain, **Check again** reconciles the original hash only. Keep the signer tab and original private link. A failed broadcast can still cost fees. Download a certificate only after confirmation and verify the original hashes independently.
 
 ## Rights
 
Original kit code: MIT, see `LICENSE`. Third-party components retain their own terms; in particular, snarkjs is GPL-3.0. The package is private. No public service or publication is implied.
