# Bagle Game Kit · local workspace

For a game author adding a guest or bot to an existing game. The ballot package, multiplayer room examples, creator console and local evidence checks are separate consumers in one workspace. They do not share your live match or grant each other authority. This private source profile is not the npm tarball, a managed host or a live receipt.

## How to run

Use a clean trusted source tree on Windows x64, Node 26.13.1 and npm 12.2.3. Keep the terminal and browser profile private. Use a fresh dependency directory; `npm ci` replaces installed packages. From the source root, in PowerShell with the reviewed npm cache prepopulated:

```powershell
foreach ($dir in 'kit','tools/stellar','platform/releases','platform/renderers','platform/metering/sdk') {
  npm ci --prefix $dir --offline --ignore-scripts --no-audit --no-fund --strict-peer-deps
  if ($LASTEXITCODE) { throw "Missing or incompatible locked dependencies for $dir" }
}
node entry/link.mjs
```

The link command makes project-local first-party package junctions. If you only want to play, `node entry/start.mjs` needs no wallet, model, native build or environment settings. It marks the two native groups incomplete.

For the complete offline exercises, use Rust 1.97.1 with `wasm32v1-none`, the MSVC build tools, cached locked crates and Stellar CLI 30.0.1 on PATH (or set `BAGLE_STELLAR_CLI` to its absolute path). Optionally set `CARGO_TARGET_DIR` to an absolute scratch directory throughout. Run `node entry/build.mjs` once. Keep the generated `artifacts/entry-inputs.json` and its referenced executables private and trusted. Never accept this manifest from someone else. Rebuild after moving the tree or changing inputs.

Set `BAGLE_CHANNEL_WASM` to the absolute path of the separately built [Stellar payment channel dependency](../contracts/metering-host/README.md), SHA-256 `4a4b2eabfd2c1ad4c294052ebc743426c09cdfde4de8439fc1256856acd3711a`. No binary download or alternate version is automatic. The channel and tool caches are prerequisites, not included in this source tree. Start the workspace:

```powershell
node entry/start.mjs --proofs
```

Open the printed loopback address. The browser cannot start checks or assign console roles. The terminal runs checks in fresh processes while the rooms remain available. Type `quit` to drain checks and close the local servers. `node entry/check.mjs` runs just the complete evidence path, emits JSON group reports and exits nonzero if any group fails.

## Try the workflow

1. **Author.** Follow [the Kit manual](../kit/README.md) to create a Council starter and add the project skill. Compare the guest and replacement policy. The author check actually installs the skill in a disposable directory, compares the CLI starter with the MCP template, verifies the bundled proof and rejects a different context. This is automation, not an independent developer trial.
2. **Play.** In Detention choose Free, offer Rue’s seat, open the private guest link in a fresh tab and submit one legal ballot. The school decides whether to apply it. In the Beacon renderer studio use two fresh tabs, two names and different renderers. Find a public match in both, mark both ready and start as host. Push on one side and hold on the other. Switch renderer without rejoining. The plain Beacon lobby is a separate server.
3. **Operate.** Request a code in the console. In the host terminal type `allow <tab code> creator alpha` with the displayed code. Use separate tabs for player, operator and sponsor. Never share a tab code, invite or terminal. The release check exercises two real local builds, rollback and rejected operations on its own disposable Beacon project; it does not deploy your project.
4. **Verify.** Expand the six check groups. Spicy: W-address deposit attribution, hybrid ML-DSA approval, opt-in fleet updates and confidential balances with scoped audit. Wild: incremental MPP, constrained treasury and guarded markets for both compute and qualified agents. Read each refusal and limit. The wallet is an encrypted local model, not a zero-knowledge token contract. Cross-chain observations are synthetic. The local Soroban hosts use test inputs; no real funds, services, public ledger transactions or market participants are involved.

A local pass does not establish a human match, public contract deployment or creator payout. The host knows the votes. Only a separately authorized proof-gated testnet run and independent ledger check can establish the live split.
