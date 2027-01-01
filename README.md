# Bagle

## Bagle Game Kit

Bring your existing game and coding agent. Let a guest or agent take one decision. Your game enforces the rules; Stellar can independently verify the result and pay creators. Free play needs no wallet or paid model.

### What works in this checkout

**Try one handoff in Detention.** Inspect [detention.patch](submission/detention.patch), then follow the [workspace setup](entry/README.md). Choose **Free → Host guest meeting**, let a guest cast Rue’s ballot, then return Rue to the bot on a fresh round. The game decides whether to count the move. Free play does not trigger a payment.

Full-checkout evidence: [Verify the creator split](submission/evidence/creator-split.md) from a **previous** Stellar Testnet meeting. Change the meeting context and the verifier refuses it. [Spicy and Wild evidence](submission/evidence/README.md) covers the separate exercises. [How the kit fits](submission/README.md#how-the-kit-fits) compares the creator workflows.

**Try the author tools separately.** Stop the game server first. Run `node kit/cli.mjs init sample`, `node kit/cli.mjs check sample`, then `node kit/cli.mjs demo sample`. Stop the demo with Ctrl+C. For your own project, `node kit/cli.mjs import <trusted-directory>` inspects a trusted directory without converting or hosting it. The standalone package covers scoped ballot decisions. The full workspace adds multiplayer, renderers, a creator console and offline checks.

In the full checkout, `docs/room-v2.md` specifies the portable game harness and `docs/beacon-v2.json` pins the shared conformance exercise. These are design inputs, not v1 package commands or a runtime qualification.

## How to run

For the combined workspace, [prepare the locked inputs](entry/README.md) and run `node entry/start.mjs --proofs`. For the standalone author package, start with `kit/README.md`. For the separate Ship source archive, follow the study below.

### Historical Ship and inference study

The separate browser edition below hosts Impostor Ship on the operator’s machine for one person and three AI companions. Its campaign tooling, evidence format and permissions are independent of kit room passes. No game download, account, wallet, model key or third-party room service is required for local play.

On the **host** use Windows x64, .NET SDK 11.0.100, Node 26.13.1 and the native build prerequisites below. From a clean checkout, run `dotnet restore Bagle.slnx --locked-mode` then `./publish.cmd` once. **Ship only:** start the private game with:

```powershell
node games/ship/server.mjs
```

Open `http://127.0.0.1:48372/` on the host. Select **Start match** for three local AI opponents. Use WASD, tap the deck or drag the touch joystick. Press M for the ship map, E to use a station or call a meeting, R to report and Q to strike. **How to play** covers voting, ghosts and impostor controls. During a meeting, “I suspect Moth” or “I suspect Beacon” can influence Tess but never override a direct sighting. Under **Crew**, switch an AI seat between two local policies. A shared link creates a new lobby on this host, not access to a match. This build listens on loopback, not a public URL.

The approved [MIT host rules](https://github.com/multiplayeragent/impostor-ship/blob/1af597e24a2bd05ecb734dd2b05a40d2eeec31cf/index.html) are © 2026 Multiplayer Agent. See `games/ship/upstream/LICENSE`. The rules predate the contest. Bagle adapts the host, replaces the shared room, native bots and rendering, and adds the Kestrel deck, original graphics, filtered observations, local runtime decisions and private lobby. No third-party SDK, artwork, sound, telemetry or public leaderboard is loaded. The operator can see game state; the host is trusted, not a fairness oracle.

For configuration and evidence format checks without launching a game:

```powershell
dotnet restore Bagle.slnx --locked-mode
dotnet run --project src/Bagle.Cli --no-restore -- check examples/offline.json
dotnet run --project src/Bagle.Cli --no-restore -- inspect evidence/synthetic.json
```

`check` without a file uses the offline profile. The supported native host target is `win-x64`; other host platforms are not validated. To check the presence of local Docker tooling, set `mode` to `docker-local` and `agent` to a nonempty YAML file’s path relative to the configuration. Use a `*.local.json` file and never put credentials in the profile. This checks file and executable presence, not YAML contents or connectivity.

`inspect` checks whether a receipt bundle can be read under the evidence contract. It does not query the network or establish that a payment or a match happened. `evidence/synthetic.json` is invented example data, not Stellar evidence.

#### Opening a private lobby

Open a preset on a machine with locally reviewed inputs. From the repository root:

```powershell
dotnet run --project src/Bagle.Cli --no-restore -- crew open examples/crew/crew.link examples/crew --trust examples/crew/trust.json
```

Read the preview. To accept exactly those choices, repeat the command with `--accept` and the displayed review ID. The example uses local test inputs. A real recipient supplies their own trusted sources and permissions, not a trust file from the person sending the crew. A lobby is not a game connection or permission to spend.

Run `dotnet run --project src/Bagle.Cli --no-restore -- runtime self-check` for a local rules-only exercise of three seat controllers. The self-check does not test a model, a Docker installation or an actual game clock.

Docker Agent v1.153.0 is the opt-in external runtime. `runtime profile dmr ai/qwen3:0.6B-F16 http://127.0.0.1:12434/engines/v1/` previews a tagged local profile without loading a model. See `examples/runtime/` for configuration examples. A live host must pin the standalone executable, preload the chosen local model, restrict network destinations, and enable Docker Model Runner separately. MCP over standard input/output is a transport, not a sandbox. Startup time, aggregate memory and model quality are not established by the rules-only self-check.

The default ship uses the Native AOT `bagle room` command as a private controller process. Its local policies receive legal choices for one seat at a time and must await a game acknowledgment. No LLM is required. Source digests in `games/ship/crew/` check the approved rule and agent source snapshots, not the integrity of a compiled executable. After native publish, run `node --test games/ship/*.test.mjs tools/rooms/*.test.mjs` for the local match, privacy and handover checks.

#### Building the native command

Install the Visual Studio C++ desktop workload with MSVC 14.51.36231 and Windows SDK 10.0.26100.0. The native build script selects and checks those versions. After locked restore:

```powershell
dotnet test Bagle.slnx --no-restore
./publish.cmd
./artifacts/native/bagle.exe check
```

Successful restore, tests, publish and `check` each exit 0. The executable prints `Bagle win-x64 / offline: local prerequisites checked. No services or game tested.` A missing file, unsupported target or missing prerequisite exits 1; invalid command syntax exits 2.

#### Checking captured evidence

Build the native reader above, then use Node 26.13.1 and npm 12.2.3. Restore the independent Stellar decoder once with `npm ci --prefix tools/stellar --ignore-scripts --no-audit --no-fund`. The check itself runs offline:

```powershell
node tools/stellar/verify.mjs evidence/stellar-synthetic.json
```

This example is synthetic, not an entry or a receipt for a real payment. It includes locally encoded XDR. The smaller `evidence/synthetic.json` demonstrates only the exchange format and is not valid transaction evidence. The checker uses the native reader on the same bytes, decodes the supplied transactions and events, replays both campaigns in memory, and compares reported usage, charge, cumulative payout and return. It rejects missing, replayed, swapped and inconsistent records. Use `--sha256` with a digest obtained separately to check a specific capture. A self-consistent capture alone cannot prove ledger inclusion, truthful usage reports, fair play or a real match.

For a recorded run only, `--rpc https://...` asks a judge-selected Stellar testnet RPC to corroborate ledger anchors, transactions and event identities. The endpoint sees public metadata including the transaction hashes. Missing or expired history is reported as unavailable, not as live confirmation. Contradictory records fail. No tool sends a transaction.

#### Operator controls

The testnet-only receiving contract (`contracts/receiver`) restricts authorized releases to preset campaign treasuries. It cannot distinguish the original deposit routes inside a pooled balance. `tools/stellar/campaign.mjs` records decoded transfers by event and position and reconciles the released allocation. Use a dedicated persistent database and independently approved sources and treasury mapping for real operation, never values supplied by a player.

`tools/sponsor/` wraps a fixed operator Otari instance. A single operator process owns a durable database per funded allocation. Configure and verify the provider, input bound, output limit and independent USD budget before use. Disable retries, routing fallbacks, tool loops and content capture at every layer. Only measured totals can produce a charge. A missing result or pending authorization must not be retried blindly. Do not store credentials in a crew file.

#### Optional hosted ballot

The ordinary command supplies **no sponsorship**. On a separately funded host, review the sponsor, provider, cap, tariff (1 stroop per input token, 5 per output token) and expiry. Choose local control or an uncast vote on interruption, then explicitly accept that offer. A shared crew link carries no consent. A rematch is free.

One hosted vote may send numbered choices, the meeting type and a public strike allegation if it names an option. No names, roles, private sightings or chat. Stop blocks new work, not information already sent or amounts already authorized.

The first eligible ballot goes ahead even without an allegation. Testimony is not proof. The game clock continues on Stop. Controller swaps pause for every AI during a sponsored vote; the UI hides the funded seat, but timing may still give clues. After play, “Hosted ballot counted” includes a receipt reference you can compare with the independent checker. A counted Skip is a real vote, not proof the winner changed. “No confirmed hosted ballot” means an attempt but no confirmed game effect; “Hosted ballot unused” means no attempt. Neither the receipt nor a game result proves payout or return. The automated checks use a loopback provider and a controlled acknowledgment, not a real payment.

After the native build and locked npm restore, run the offline checks with `node --test tools/stellar/*.test.mjs tools/sponsor/*.test.mjs`. The receiver uses Rust 1.97.1 with the `wasm32v1-none` target and Stellar CLI 30.0.1. From the repository root:

```powershell
cargo test --locked --manifest-path contracts/receiver/Cargo.toml
stellar contract build --manifest-path contracts/receiver/Cargo.toml --locked
```

##### Channel operator

Only with current, separate permission for each run, from a reviewed clean checkout:

```powershell
node tools/stellar/operator.mjs <run.local.json> <approved-config-sha256> <absolute-private-directory>
```

Use a new directory outside the checkout under a trusted local parent. Reuse the same private root for the campaign epoch, never a copy. Protect it like a payment credential: the close operation contains a redeemable voucher. Never share journals or configuration. A single interactive process owns the root. Supply `BAGLE_OTARI_KEY` privately to that process for inference only. Never put keys in JSON or command lines.

Approve exact UTF-8 JSON bytes separately. Required fields:

- `purpose` (`meter` or `match`), `candidateRevision` (full reviewed commit), `rpc` (credential-free HTTPS testnet endpoint), `name`, `seatId` (Night Shift AI), `expiresAt` (Unix milliseconds), `depositStroops`, `salt` (32 bytes, lowercase hex), `allowedSources` (addresses), `routes` (two objects with `campaignId`, `routeId`, `treasury`; first funds the channel).
- `pins`: `networkPassphrase`, `resetAnchor` (`ledger`, `ledgerHash`), `xlmSac`, `receivingContract`, `authority`, `receiverCodeHash`, `campaignId`, `routeId`, `releaseId`, `instance`, `codeHash`, `treasury`, `recipient`, `commitmentPublicKey`, `refundDelay`, `capStroops`. Use canonical decimal strings for ledger, routes, delay and amounts; lowercase hex for hashes, raw commitment public key and 16-byte campaign and fresh release IDs. Verify the deployed receiver and channel code, derived instance and distinct account roles independently.
- `otari`: one of loopback `port` or HTTPS `origin`, plus `provider`, `model`, `servedModel`, `maximumPromptTokens`, `maximumOutputTokens`, `framingTokens`, `timeoutMs`. Allow space for the entire ASCII prompt plus framing; the worst-case token tariff must fit the cap. Approve data handling, provider USD ceiling and network fees separately.
- `signer`: absolute `executable` and `sha256` of a separately approved external signer. It receives one JSON line on stdin with `challenge`, `commitmentXdr`, `cumulativeStroops`; return only the same `challenge` and `payload` (`action` = `voucher`, `amount` = cumulative decimal string, `signature` = hex) as one JSON object on stdout, ≤16 KiB, exit zero. No shell, arguments or HTTP signing service.

1. `deposits <hashA> <hashB>` collects equal direct transfers. `prepare release` writes a private unsigned operation and reports its path and digest. The owner simulates, builds, signs and submits outside Bagle. `observe release <hash>` records the result. `funding` independently replays both routes, not game or payment proof.
2. `prepare open`, then `observe open <hash>` **before closing**. Use `meter` for one non-game study or `play` for the loopback game on port 48372. Each needs its own fresh allocation, approval and stores. Neither retries. `stop` fences paid work; `status` shows outstanding work and totals.
3. `prepare close`, then `observe close <hash>` or, without signed work, `observe close_start <hash>`. If a return remains pending, wait until effective, `prepare refund` and `observe refund <hash>`. A pending return is not a refund.
4. `export` only after a normally completed match with one confirmed paid action, reconciliation and fresh RPC corroboration. Review `recorded.json` including embedded XDR before any disclosure. Supply its digest separately to the reviewer. `quit` stops the host and closes the stores.

Never repeat an uncertain submission. Observe the original successful transaction or, only after independently proving non-execution, use `recover <kind> confirmed-not-executed`. After Stop, `reconcile <credential-file>` accepts the original signer response. `reconcile unsigned <authorizationId>` is your attestation that the signer is fenced and never issued that exact intent. Otherwise keep the hold. Expiry is not permission to recover; obtain separate renewed authority before further action.

Keep the original configuration unchanged. After expiry, recovery, reconciliation and close/refund preparation require `BAGLE_RECOVERY_FILE` and the separately approved `BAGLE_RECOVERY_SHA256` of its exact JSON bytes: `purpose` = `recovery`, original `configSha256`, original `releaseId`, new `expiresAt` (Unix milliseconds). This cannot start inference, prepare a new release or open another channel.
