# Bagle

Bagle is for people who want to play a private multiplayer round with AI filling the other seats. The game-independent tools do not launch a game or verify a live match.

## How to run

Use Windows x64 and .NET SDK 11.0.100. From this checkout:

```powershell
dotnet restore Bagle.slnx --locked-mode
dotnet run --project src/Bagle.Cli --no-restore -- check examples/offline.json
dotnet run --project src/Bagle.Cli --no-restore -- inspect evidence/synthetic.json
```

`check` without a file uses the offline profile. No environment variables, wallet, game or paid key are required. The supported target is `win-x64`; other platforms are not validated. To check the presence of local Docker tooling, set `mode` to `docker-local` and `agent` to a nonempty YAML file's path relative to your local configuration file. Use a `*.local.json` file and never put credentials in the profile. This is a file and executable presence check, not a YAML audit or a connection test.

`inspect` checks whether a receipt bundle can be read under the evidence contract. It does not query the network or establish that a payment or a match happened. `evidence/synthetic.json` is invented example data, not Stellar evidence.

## Opening a private lobby

Open a preset on a machine with locally reviewed inputs. From the repository root:

```powershell
dotnet run --project src/Bagle.Cli --no-restore -- crew open examples/crew/crew.link examples/crew --trust examples/crew/trust.json
```

Read the preview. To accept exactly those choices, repeat the command with `--accept` and the displayed review ID. The example uses local test inputs. A real recipient supplies their own trusted sources and permissions, not a trust file from the person sending the crew. A lobby is not a game connection or permission to spend.

Run `dotnet run --project src/Bagle.Cli --no-restore -- runtime self-check` for a local rules-only exercise of three seat controllers. The self-check does not test a model, a Docker installation or an actual game clock.

Docker Agent v1.153.0 is the opt-in external runtime. `runtime profile dmr ai/qwen3:0.6B-F16 http://127.0.0.1:12434/engines/v1/` previews a tagged local profile without loading a model. See `examples/runtime/` for configuration examples. A live host must pin the standalone executable, preload the chosen local model, restrict network destinations, and enable Docker Model Runner separately. MCP over standard input/output is a transport, not a sandbox. Startup time, aggregate memory and model quality are not established by the rules-only self-check.

## Building the native command

Install the Visual Studio C++ desktop workload with MSVC 14.51.36231 and Windows SDK 10.0.26100.0. The native build script selects and checks those versions. After locked restore:

```powershell
dotnet test Bagle.slnx --no-restore
./publish.cmd
./artifacts/native/bagle.exe check
```

Successful restore, tests, publish and `check` each exit 0. The executable prints `Bagle win-x64 / offline: local prerequisites checked. No services or game tested.` A missing file, unsupported target or missing prerequisite exits 1; invalid command syntax exits 2.

## Checking captured evidence

Build the native reader above, then use Node 26.13.1 and npm 12.2.3. Restore the independent Stellar decoder once with `npm ci --prefix tools/stellar --ignore-scripts --no-audit --no-fund`. The check itself runs offline:

```powershell
node tools/stellar/verify.mjs evidence/stellar-synthetic.json
```

This example is synthetic, not an entry or a receipt for a real payment. It includes locally encoded XDR. The smaller `evidence/synthetic.json` demonstrates only the exchange format and is not valid transaction evidence. The checker uses the native reader on the same bytes, decodes the supplied transactions and events, replays both campaigns in memory, and compares reported usage, charge, cumulative payout and return. It rejects missing, replayed, swapped and inconsistent records. Use `--sha256` with a digest obtained separately to check a specific capture. A self-consistent capture alone cannot prove ledger inclusion, truthful usage reports, fair play or a real match.

For a recorded run only, `--rpc https://...` asks a judge-selected Stellar testnet RPC to corroborate ledger anchors, transactions and event identities. The endpoint sees public metadata including the transaction hashes. Missing or expired history is reported as unavailable, not as live confirmation. Contradictory records fail. No tool sends a transaction.

## Operator controls

The testnet-only receiving contract (`contracts/receiver`) restricts authorized releases to preset campaign treasuries. It cannot distinguish the original deposit routes inside a pooled balance. `tools/stellar/campaign.mjs` records decoded transfers by event and position and reconciles the released allocation. Use a dedicated persistent database and independently approved sources and treasury mapping for real operation, never values supplied by a player.

`tools/sponsor/` wraps a fixed operator Otari instance. A single operator process owns a durable database per funded allocation. Configure and verify the provider, input bound, output limit and independent USD budget before use. Disable retries, routing fallbacks, tool loops and content capture at every layer. Only measured totals can produce a charge. A missing result or pending authorization must not be retried blindly. Do not store credentials in a crew file.

After the native build and locked npm restore, run the offline checks with `node --test tools/stellar/*.test.mjs tools/sponsor/*.test.mjs`. The receiver uses Rust 1.97.1 with the `wasm32v1-none` target and Stellar CLI 30.0.1. From the repository root:

```powershell
cargo test --locked --manifest-path contracts/receiver/Cargo.toml
stellar contract build --manifest-path contracts/receiver/Cargo.toml --locked
```

### Channel operator

`tools/stellar/session.mjs` accepts a campaign book, a private persistent journal and operator-approved testnet pins. Use one journal per allocation. Keep that database outside any export: an accepted voucher can authorize payout. Verify the network and reset anchor, XLM SAC, receiver and channel code hashes, deployment salt and resulting instance, four separate authorities, treasury route, cap and refund delay against the approved deployment.

`prepareRelease` reserves credited receiver funds. Use `observe` on the verified release before `prepareOpen`. After observing the opening, use a dedicated sponsor store with the same release ID and cap. `request` returns a local MPP challenge and commitment bytes for the external authorizer. `accept` verifies the credential and persists the exact cumulative amount and signature together before acknowledging the meter. Never request another signature for an unresolved intent. After a restart, recover the previously accepted pair or reconcile the original signer’s result.

Stop the meter before `prepareClose`. A positive unpaid remainder stays pending until a confirmed return reaches the campaign treasury. Without any signed work, `close_start` starts a waiting period; `prepareRefund` requires the effective ledger. A pending operation must be checked against the approved ledger source before retrying. These methods return unsigned operation XDR or verify supplied observations. They do not simulate, sign, submit, fetch ledger state or provide an authenticated HTTP payment endpoint.

If interrupted after preparation, first reconcile the submission with the authorized ledger source. If executed, pass the original successful capture to `observe`. Only after establishing non-execution may the operator use `recoverPrepared` with the allocation ID, operation kind and explicit `confirmedNotExecuted: true` to retrieve the same unsigned operation. An unknown submission status is not a failed submission.
