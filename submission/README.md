# Bagle Game Kit

Bring your existing game and coding agent. Let a guest or agent take one decision. Your game enforces the rules; Stellar can independently verify the result and pay creators. Free play needs no wallet or paid model.

**Follow one ballot in Detention.** Inspect [detention.patch](detention.patch) against the 34-file school snapshot `2be9dd3becc15a25397bc567fcdb9bb695228110`. From the exported root, `git apply --reverse --check detention.patch` checks the integration without editing files. The author added a guest controller, paused the first meeting before the final vote and connected the proof to the tally.

After setup, [host a Free guest meeting](#give-a-guest-one-consequential-vote). Let a guest vote as Rue, then return Rue to the bot on a new round. Next, [check the recorded split](#check-the-recorded-stellar-result) from an earlier meeting and change the context to see the verifier refuse it. Free play does not create this payment. The buyer paid for certification, not a vote.

[Verify the creator split](evidence/creator-split.md) · [Spicy and Wild evidence](evidence/README.md)

## How to run

From the exported source root on **Windows x64**, use Node **26.13.1**, npm **12.2.3**, Windows `tar.exe` and Chromium. Use a fresh, trusted directory and PowerShell. Setup uses the npm registry and locked dependencies; no package lifecycle scripts. For a prepopulated cache add `--offline`. Do not run as administrator. There are no mandatory environment variables for local play.

```powershell
foreach ($dir in 'kit','tools/stellar','platform/releases','platform/renderers','platform/metering/sdk') {
  npm ci --prefix $dir --ignore-scripts --no-audit --no-fund --strict-peer-deps
  if ($LASTEXITCODE) { throw "Install failed in $dir" }
}
node entry/link.mjs
```

**Start:**

```powershell
node entry/start.mjs
```

Open the printed loopback URL. Keep the host terminal private. Type `quit` there to close local servers. The default run checks the packed author tools, release rollback, wallet and treasury examples. Two native groups are explicitly incomplete without the optional build below. A local check is not a testnet transaction.

### Give a guest one consequential vote

1. Open **Detention, Please!** Choose **Untimed**, leave meeting mode at **Free**, then **Host guest meeting** (not Enter school). Open the guest link in another tab on this machine. Don't share it. The guest controls only Rue’s first ballot.
2. In the host tab start the round. Use **Map → Assembly hall**, walk to the bell, ring it after the cooldown and choose **Listen · open Rue’s ballot**. If another meeting starts first, use that discussion.
3. Within 20 seconds choose a legal option in the guest tab and lock it. Look for **Guest ballot counted** on both sides. In the host tab cast the last ballot. Try a fresh round and return the guest seat to the bot before submission: the old invitation can no longer vote.

This replays the **gameplay**, not a paid transaction. The recorded testnet run below used separate Chromium agents, a local prover, isolated testnet signers and the Kit checkout API, not the manual wallet UI. No keys are shipped. Two earlier seal orders expired without executing. Never resubmit an uncertain order.

### Install a two-player game outside the workspace

To try multiplayer without the ballot rules, start in the exported root with the same Node and npm versions. Choose a **new** directory next to the export. This path packs Room and Lobby locally and installs only those two packages, offline. It needs neither the five dependency installs above nor a running workspace.

```powershell
node platform/install-web.mjs ../last-light
cd ../last-light
npm start
```

Open the printed loopback address in two tabs. Give each player a name. Choose **Create room** in the first tab, then **Invite player**. Enter the one-time code in the second tab and choose **Join with code**. Keep the invitation private.

1. Choose **Mark ready** in both tabs. Wait until the host sees both players ready, then choose **Start match**.
2. As Sun, take two lights. As Moon, take one. Both tabs should show **4 lights left**.
3. Disconnect Moon, then choose **Resume seat or view** before the displayed deadline. The board should still have four lights and Sun should still be next. Take two lights each, Sun first. Both tabs should show **Moon wins!**

Stop the host with Ctrl+C. The [game rules](platform/web/game.mjs) decide which moves count. The [host](platform/web/host.mjs) connects them to the room and the [client](platform/web/play.mjs) renders each player's view. This sample has no Stellar payment or certificate.

### Integrate and operate

- **Try the standalone starter:** Stop the workspace with `quit`. Run `node kit/cli.mjs init sample`, then `node kit/cli.mjs check sample`. Run `node kit/cli.mjs demo sample` and compare guest and policy ballots. Stop the demo with Ctrl+C before restarting the workspace. The package covers scoped seven-seat decisions, not arbitrary engine networking. [Kit manual](kit/README.md) · [Coding skill](kit/skills/bagle-game-kit/SKILL.md) · [Game integration](examples/detention/school/guest.js).
- **Bring an existing game:** `node kit/cli.mjs import <trusted-directory>` inspects a trusted build. With `server.mjs` and `index.html` it proposes a descriptor for you to review and save. For other layouts, supply `bagle.json` with the actual entry and preview paths. Import does not convert or host the game.
- **Use your agent:** In `sample`, run `node ../kit/cli.mjs install-skill codex` or use `claude`. Review the project skill. Configure a stdio MCP client with Node and the absolute `kit/cli.mjs` path followed by `mcp`. Ask it to check a public seat view and verify the example. `import`, `preview` and `release-plan` inspect a trusted build; plans are unsigned. Never hand the agent a signer credential.
- **Play Beacon:** Open the renderer studio twice in fresh tabs. Use different names, opt in to public matching on this local host, find a match and mark both ready. Start as host. Push on one side and hold on the other before the same deadline. Switch between plain JavaScript, Phaser, Three.js and React without changing seat. [Room protocol](docs/room-v2.md).
- **Run a release:** Open Creator console. Request a tab code, then type `allow <code> creator alpha` with the displayed code in the host terminal. Use separate tabs for operator and player access. Inspect builds and compare the workspace’s two-build promotion and rollback check. It operates a separate trusted Beacon fixture, not a deployment of your own game. [Workspace guide](entry/README.md).

## Check the recorded Stellar result

Certification atomically paid **0.008 test XLM to the author** and **0.002 test XLM to the artist** on Stellar Testnet. No real money changed hands. See the [creator split case](evidence/creator-split.md) for the transaction table, fees, file digests and read-only ledger check. The proof verifies the committed tally, not voter identity or match fairness. The host knows the votes; the demo setup is unaudited.

Verify the receipt offline from the exported root, without a private server or wallet:

```powershell
$env:BAGLE_RELEASE_CONFIG = (Resolve-Path evidence/release.json).Path
node kit/cli.mjs verify evidence/verdict.json --sha256 9669ab211918c3fce94ff954f9d2bb88624b2c575b892e35bf2c74524b65d508 --context badf15f9bb464fe17e1818a453bea5d73b7359c1650189b8c05d87ece5fd0194
```

Expect `Proof valid; ledger inclusion not checked` (exit 0). A different meeting context gives `conflict` (exit 1).

## Reproduce the seven optional exercises

For the native groups install Rust 1.97.1 with `wasm32v1-none`, MSVC build tools and Stellar CLI 30.0.1. Prepopulate the locked Cargo cache for `contracts/policy`, `contracts/verdict`, `contracts/fleet`, `contracts/market` and `contracts/metering-host` using `cargo +1.97.1 fetch --locked --manifest-path <directory>/Cargo.toml` for each. The separate, unaudited `stellar-experimental/one-way-channel` dependency must be built at GitHub revision `25dea1b303495a7a4184af7605bbb7671ff08da6` using the same toolchain and `stellar contract build --manifest-path contracts/channel/Cargo.toml --locked` in its own source root. Set `BAGLE_CHANNEL_WASM` to the absolute path to its `target/wasm32v1-none/release/channel.wasm`; required SHA-256 `4a4b2eabfd2c1ad4c294052ebc743426c09cdfde4de8439fc1256856acd3711a`. No compiled dependencies are bundled. See [the build instructions](entry/README.md) for optional `BAGLE_STELLAR_CLI` and `CARGO_TARGET_DIR`. For regenerating local tally proofs see [Go prover setup](kit/README.md); no proving executable is needed for replay.

From this source root run `node entry/build.mjs`, then use `node entry/start.mjs --proofs` instead of the default start command. Expand Verify for the outcomes and refusals, or run `node entry/check.mjs` without the UI.

These are local exercises, separate from the recorded creator split.

| Direction | Local evidence and limit |
|---|---|
| [Per-sponsor deposits](evidence/sponsor-routes.md) | W-address allocation and replay denial against synthetic Stellar XDR. |
| [Hybrid treasury approval](evidence/hybrid-approval.md) | Administrator plus ML-DSA-65 policy change on local Wasm; retired key rejected. |
| [Shared fleet](evidence/shared-fleet.md) | Enrolled issuers update and roll back; pinned issuer stays put. |
| [Confidential wallet](evidence/confidential-wallet.md) | Encrypted amounts and scoped auditor reconciliation; not a live confidential token or ZK wallet. |
| [Streaming payments](evidence/metered-play.md) | Incremental MPP vouchers, interrupted work, Stop and local channel settlement; synthetic usage, no paid AI. |
| [Cross-chain treasury](evidence/sponsor-treasury.md) | Guardrails and recovery against simulated CCTP, OFT and ITS observations; no cross-chain funds moved. |
| [Guarded markets](evidence/guarded-markets.md) | Local compute and qualified-agent reservation, refusal and recovery; no independent suppliers, buyers or commercial revenue. |

## How the kit fits

[Spawn](https://www.spawn.co/) inspired the short path from making games with friends and coding agents to playing together. Bagle starts in a project you already own. It is not an in-product game builder or distribution network.

| Creator job | Reference | Bagle’s boundary |
|---|---|---|
| Review an integration with a coding agent | Multiplayer Agent | Inspect the proposed files and decide what to keep. No one-click hosting. |
| Bring players together | Playroom | Join, reconnect and return to a lobby. No party-queue parity claim. |
| Hand over a decision | PlayerThree | A replaceable seat lease limits control. It does not host general-purpose agents. |
| Preserve game authority | Photon Fusion Web | Keep physics and move validation in the game. No replication parity claim. |
| Operate a release | Beamable | Rehearse promotion and rollback locally, not managed LiveOps. |
| Prove a result | ZKGameKit | Verify a committed tally, not every rule or move in a match. |

These are design comparisons, not measurements of speed, cost or feature parity.

## What to evaluate

- **Working product:** reproduce the controller handoff, multiplayer turns, rollback and independent receipt check above.
- **Innovation:** [SoroDOOM](https://stellar.org/frontier/projects/sorodoom/) replays a game from chain data and [ZKP Pong](https://stellar.org/frontier/projects/zkp-pong/) proves a match followed the rules. Bagle proves a narrower hidden tally before paying creators, while the game keeps authority. [Quarterly Ascension](https://stellar.org/frontier/projects/quarterly-ascension/) pays for agent actions on testnet. Bagle’s separate **local** sponsorship path routes credit to a room, meters a decision and enforces Stop: late output cannot act and outstanding amounts are reconciled. This is not a live inference claim.
- **Market fit:** a fresh coding agent using the package built a rescue-lead election. A guest changed a tie into a win; revocation restored the bot result. Offline dependency setup required the locked tree. This is an integration observation, not human demand or a comparative benchmark.
- **Code quality:** `node --test kit/ledger.test.mjs kit/receipt.test.mjs platform/room/beacon/replay.test.mjs platform/releases/releases.test.mjs platform/releases/trusted-preview.test.mjs` checks negative receipts, room protocol replay, tenant boundaries, build pins and recovery. Run `node entry/check.mjs` twice after native setup and compare both Beacon artifact IDs under Build and rollback. This checks deterministic identities of the same trusted inputs, not arbitrary build reproducibility or isolation of hostile code. Managed hosting, paid inference, mobile/native engines and commercial qualification are not demonstrated.

The underlying school game predates this integration. See [its notice](examples/detention/NOTICE), [the contract attribution](contracts/verdict/NOTICE) and [source notices](NOTICE). Original contributions are MIT-licensed in this candidate; third-party terms remain in force.
