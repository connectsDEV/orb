# Bagle Game Kit

[Inspect the exact game integration diff](detention.patch) against the 34-file school snapshot `2be9dd3becc15a25397bc567fcdb9bb695228110`. From the exported root, `git apply --reverse --check detention.patch` checks it without modifying files. The game author added a guest controller, paused the first hearing before the last vote and wired the proof to the actual tally. The guest client saw its ballot counted; the host and guest saw the same first commitment. [Verify the resulting testnet split](#check-the-recorded-stellar-result).

Bring a game and your coding agent. Let a guest take a bot’s next decision without giving them the whole game state, wallet access or a permanent seat. Try a controller swap, run a multiplayer room, operate a release and independently check a real Stellar payment. Ordinary play is free and needs no wallet or model account.

**Start with the game, not the blockchain.** The game chooses what a controller sees, validates its move and acknowledges the effect. The optional certificate pays two creators only if a Soroban contract verifies the tally against the commitments. It buys certification, not a vote.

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

- **Start a game:** From a second terminal run `node kit/cli.mjs init sample`, then `node kit/cli.mjs check sample`. Try `node kit/cli.mjs demo sample` and compare guest and policy ballots. The standalone package covers scoped seven-seat decisions, not arbitrary engine networking. [Kit manual](kit/README.md) · [Coding skill](kit/skills/bagle-game-kit/SKILL.md) · [Game integration](examples/detention/school/guest.js).
- **Use your agent:** In `sample`, run `node ../kit/cli.mjs install-skill codex` or use `claude`. Review the project skill. Configure a stdio MCP client with Node and the absolute `kit/cli.mjs` path followed by `mcp`. Ask it to check a public seat view and verify the example. `import`, `preview` and `release-plan` inspect a trusted build; plans are unsigned. Never hand the agent a signer credential.
- **Play Beacon:** Open the renderer studio twice in fresh tabs. Use different names, opt in to public matching on this local host, find a match and mark both ready. Start as host. Push on one side and hold on the other before the same deadline. Switch between plain JavaScript, Phaser, Three.js and React without changing seat. [Room protocol](docs/room-v2.md).
- **Run a release:** Open Creator console. Request a tab code, then type `allow <code> creator alpha` with the displayed code in the host terminal. Use separate tabs for operator and player access. Inspect builds and compare the workspace’s two-build promotion and rollback check. It operates a separate trusted Beacon fixture, not a deployment of your own game. [Workspace guide](entry/README.md).

## Check the recorded Stellar result

No private server or wallet required. Set `BAGLE_RELEASE_CONFIG` to the included public configuration. These SHA-256 pins identify the reviewed files, not a replacement for independently checking the ledger. Compare `(Get-FileHash evidence/release.json).Hash` with `7244e76e264c09c03862e9192e52b4e398c30f2b32f48c416f3b2688fc12269c` (case insensitive).

```powershell
$env:BAGLE_RELEASE_CONFIG = (Resolve-Path evidence/release.json).Path
node kit/cli.mjs verify evidence/verdict.json --sha256 9669ab211918c3fce94ff954f9d2bb88624b2c575b892e35bf2c74524b65d508 --context badf15f9bb464fe17e1818a453bea5d73b7359c1650189b8c05d87ece5fd0194 --rpc https://soroban-testnet.stellar.org
```

Expect `corroborated` (exit 0) while the RPC retains the transactions and events. Omit `--rpc` for offline verification: `Proof valid; ledger inclusion not checked` (exit 0). Substitute another meeting context to get `conflict` (exit 1). Pruned history or an unavailable RPC can yield `unavailable` (exit 2), **not** proof of inclusion. The CLI checks the receipt, signatures, immutable contract configuration, proof, order and exact transfers. A testnet reset can remove independent history.

| Stellar testnet | Public identifier |
|---|---|
| Verdict contract | `CDBO2NUZCAIRGJXGODF2GB7RNA2KXDWZVZUC3UHNKXZE7FAQB36RDFEO` |
| Upload | `211d989b18f005fd32f447d17c8447378b99001b434af7a17461cfc648346fac` |
| Deployment · ledger 6516781 | `8ffa72da300bc64db96aa44e4848e8d8d0c11281f1d075c7c7385d998ed1c814` |
| Seal · ledger 6517216 | `6cf8a82c9ea8e52746551470b232ccb22e85cbed89979a5a68ab06d49e575745` |
| Certificate · ledger 6517224 | `438258625c7d28188cf9aafd2297a6fbfd00cb198f919538a681f9e2c7aebf8f` |

The host sealed seats 1, 2, 3, 5, 6 and 7. The game opened seat 4 after confirmation. The final result was **0 (no winning seat)**. Certification atomically paid 0.008 test XLM to the author and 0.002 to the artist. Fees: 0.0102701 test XLM for seal plus certification; 1.7259835 including upload and deployment. No real money. Ledger order proves seal before certification, not who voted, when the host learned a choice or whether the host was honest. The host knows the votes. The circuit uses a single-developer setup and is unaudited.

## Reproduce the seven optional exercises

For the native groups install Rust 1.97.1 with `wasm32v1-none`, MSVC build tools and Stellar CLI 30.0.1. Prepopulate the locked Cargo cache for `contracts/policy`, `contracts/verdict`, `contracts/fleet`, `contracts/market` and `contracts/metering-host` using `cargo +1.97.1 fetch --locked --manifest-path <directory>/Cargo.toml` for each. The separate, unaudited `stellar-experimental/one-way-channel` dependency must be built at GitHub revision `25dea1b303495a7a4184af7605bbb7671ff08da6` using the same toolchain and `stellar contract build --manifest-path contracts/channel/Cargo.toml --locked` in its own source root. Set `BAGLE_CHANNEL_WASM` to the absolute path to its `target/wasm32v1-none/release/channel.wasm`; required SHA-256 `4a4b2eabfd2c1ad4c294052ebc743426c09cdfde4de8439fc1256856acd3711a`. No compiled dependencies are bundled. See [the build instructions](entry/README.md) for optional `BAGLE_STELLAR_CLI` and `CARGO_TARGET_DIR`. For regenerating local tally proofs see [Go prover setup](kit/README.md); no proving executable is needed for replay.

From this source root run `node entry/build.mjs`, then use `node entry/start.mjs --proofs` instead of the default start command. Expand Verify for the outcomes and refusals, or run `node entry/check.mjs` without the UI.

| Direction | Local evidence and limit |
|---|---|
| Per-sponsor deposits | W-address allocation and replay denial against synthetic Stellar XDR. |
| Hybrid treasury approval | Administrator plus ML-DSA-65 policy change on local Wasm; retired key rejected. |
| Shared fleet | Enrolled issuers update and roll back; pinned issuer stays put. |
| Confidential wallet | Encrypted amounts and scoped auditor reconciliation; not a live confidential token or ZK wallet. |
| Streaming payments | Incremental MPP vouchers, interrupted work, Stop and local channel settlement; synthetic usage, no paid AI. |
| Cross-chain treasury | Guardrails and recovery against simulated CCTP, OFT and ITS observations; no cross-chain funds moved. |
| Guarded markets | Local compute and qualified-agent reservation, refusal and recovery; no independent suppliers, buyers or commercial revenue. |

## What to evaluate

- **Working product:** reproduce the controller handoff, multiplayer turns, rollback and independent receipt check above.
- **Innovation:** [SoroDOOM](https://stellar.org/frontier/projects/sorodoom/) replays a game from chain data and [ZKP Pong](https://stellar.org/frontier/projects/zkp-pong/) proves a match followed the rules. Bagle proves a narrower hidden tally before paying creators, while the game keeps authority. [Quarterly Ascension](https://stellar.org/frontier/projects/quarterly-ascension/) pays for agent actions on testnet. Bagle’s separate **local** sponsorship path routes credit to a room, meters a decision and enforces Stop: late output cannot act and outstanding amounts are reconciled. This is not a live inference claim.
- **Market fit:** a fresh coding agent using the package built a rescue-lead election. A guest changed a tie into a win; revocation restored the bot result. Offline dependency setup required the locked tree. This is an integration observation, not human demand or a comparative benchmark.
- **Code quality:** `node --test kit/ledger.test.mjs kit/receipt.test.mjs platform/room/beacon/replay.test.mjs platform/releases/releases.test.mjs platform/releases/trusted-preview.test.mjs` checks negative receipts, room protocol replay, tenant boundaries, build pins and recovery. Run `node entry/check.mjs` twice after native setup and compare both Beacon artifact IDs under Build and rollback. This checks deterministic identities of the same trusted inputs, not arbitrary build reproducibility or isolation of hostile code. Managed hosting, paid inference, mobile/native engines and commercial qualification are not demonstrated.

The underlying school game predates this integration. See [its notice](examples/detention/NOTICE), [the contract attribution](contracts/verdict/NOTICE) and [source notices](NOTICE). Original contributions are MIT-licensed in this candidate; third-party terms remain in force.
