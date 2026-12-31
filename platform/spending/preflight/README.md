# Hybrid smart-account preflight (#141)

This private, read-only operator tool has separate checks for the existing #120 offline fixture and the #141 Testnet-only candidate. The operator opens no registry, contacts no network, and does not load a contract into a host, verify approval signatures, assemble transactions or authorize a run. Both modes hold Testnet. #114 still allows **zero** external asset, fee and USD exposure.

## Check trusted offline evidence

Use Node 26.13.1 or later and the existing locked Stellar SDK in `tools/stellar`. Supply three trusted local files:

- **`review.json`** is prepared independently by the reviewer. It contains `networkId`, `wasmSha256`, `bindingSha256` and `ceilings`. Use the exact `OFFLINE_NETWORK_ID` exported by `@bagle/spending-policy`. No aliases, URL or other Stellar network are accepted in this mode. Pin the lowercase SHA-256 of the reviewed Wasm and the literal UTF-8 binding file bytes; do not regenerate the pins from a replacement artifact. `ceilings` has `maximumTotal`, `maximumDaily` (asset base units), `perResourceFee`, `perInclusionFee` and `totalFees` (stroops), all canonical unsigned decimal strings. These are synthetic review bounds, not a grant or fee quote.
- **`policy.wasm`** is the actual output of the locked Stellar CLI build, not source, a detached ABI or a hash string. The known baseline is the [reviewed #120 output](https://github.com/brianzilla/orbit/issues/120#issuecomment-8178973253), SHA-256 `d1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac`.
- **`binding.json`** is `{ wasmSha256, registryId, approvedDigest, policy, plan, proposal }`. Produce it from an isolated **genesis-revision** hybrid fixture via the [supported spending operator](../README.md): copy `registry.id`, the `approvedDigest` and `policy` passed to `registry.openPolicy`, the exact `book.proposeHybridChange(...)` result for a budget change, and the exact `book.authorize(...)` public plan for a direct transfer under the starting limits, after the existing consent, fee, transaction-source and reservation steps. Do not call `approveHybridChange`; the proposal and relay selector need no signatures. Keep the plan and proposal objects intact, include the reviewed Wasm digest, and never include keys other than the configured public key, signatures, assertions, credentials, receipts or personal material. Exporting the plan in the fixture marks its obligation unknown there; do not fake a reconciliation to reset it.

```sh
node platform/spending/preflight/cli.mjs review.json policy.wasm binding.json
```

Exit 0 means offline binding checked and testnet held; exit 1 is a refusal. Integrators with trusted in-memory data can call `preflightHybridAccount({ review, wasm, bindingJson })` from `index.mjs`; pass raw `Uint8Array` inputs for Wasm and UTF-8 JSON. There is no `ready-to-run` status. The independent reviewer checks provenance outside the tool: SHA-256 binds the supplied bytes but does not authenticate the reviewer or assign human authority. The tool checks distinct chain principals, not whether distinct people actually control them. It checks the declared ceilings and one fixture plan, not live balances, current time or cumulative exposure across a run.

## Check separate Testnet candidate evidence

Use a new `review.json` with the same fields and units as above but the exact `TESTNET_NETWORK_ID` exported here. Supply the separately compiled `bagle_spending_policy_testnet.wasm` and a new UTF-8 `binding.json` with this exact shape:

- `profile`: `testnet-hybrid-review-only-v1`; `wasmSha256`: the reviewed Testnet artifact digest.
- `policy`: `projectId`, `buildId`, `networkId`, `account`, `asset`, `merchant`, `administratorAccount`, `coApproverAccount`, `policySignerAccount`, `transactionSource`, `feePayerAccount`, `maximumTotal`, `maximumDaily`, `perResourceFee`, `perInclusionFee`, `totalFees`, `expiresAt`, `expiresLedger`, `total`, `daily`, `hybridPublicKey`. Provide canonical decimal strings for amounts, ceilings and fees; integer timestamp and ledger expiries; and a lowercase hex ML-DSA-65 public key. Use synthetic principals for local verification. Do not copy an offline registry or plan.
- `anchor`: declared local review inputs `{ at, ledger }`, not a current chain observation.
- `transfer`: `{ obligation, nonce, amount, resourceFee, inclusionFee, expiresAt, expiresLedger }`, an unsigned direct transfer under the starting policy. The account, asset, recipient and fee principals come from `policy`.
- `budgetChange`: `{ action: { kind: "budget", total, daily }, expiresAt, expiresLedger }`, a changed limit under the ceilings.

After independent provenance and constructor review, supply the exact reviewed Wasm digest from that trusted source separately from both JSON files:

```sh
node platform/spending/preflight/cli.mjs --testnet --reviewed-wasm-sha256 "$BAGLE_REVIEWED_TESTNET_WASM_SHA256" review.json bagle_spending_policy_testnet.wasm binding.json
```

The in-memory equivalent is `preflightTestnetHybridAccount({ review, wasm, bindingJson, reviewedTestnetWasmSha256 })`. The trusted digest, manifest digest, binding digest of the Wasm, and actual executable bytes must agree. The offline executable is never accepted in this mode. The checker returns a constructor `scope` tied to the reviewed code and immutable terms, a transfer intent hash, a budget proposal hash and `testnet: "held"`. It does not return an approval, relay permit, authorization XDR or transaction. It neither creates nor consumes a registry reservation. The embedded ABI cannot prove constructor behavior; never set the trusted digest by hashing a replacement file supplied with an untrusted review.

## What still holds testnet

Before any operation, #141 also requires the dated exact owner decision tied to the reviewed revision, executable and parameter hashes, endpoint/reset anchor, operations and transaction types, separated accounts and recipients, test asset, run count, all ceilings, consent, operator, expiry, abort/unknown handling, teardown, retention, disclosure and rights/regulatory review. A supported testnet path must enforce durable obligation reservation and cumulative limits, deny scope substitution/replay/racing reservations, and hold unknown delivery against exposure without blind retries. After authorization and operation, independent testnet evidence must show the missing and accepted co-approval cases, changed enforcement and excess refusal, protected rotation/recovery/upgrade, and limited-signer, passkey and sponsored-fee behavior. Neither the offline plan nor this check proves any of those live results or account-wide quantum safety.

## Scoped verification

With the trusted CLI build described in [spending policy verification](../README.md#local-verification), run from the repository root:

```sh
BAGLE_POLICY_TEST_WASM="$PWD/contracts/policy/target/wasm32v1-none/release/bagle_spending_policy.wasm" \
  node --test platform/spending/preflight/preflight.test.mjs
```

The tests use the real #120 executable; a missing path fails rather than silently skipping the artifact. They read genuine unsigned fixture output through the existing operator and exercise local substitutions only.

For a separate candidate from the repository root, use `node platform/spending/preflight/prepare-testnet.mjs "$candidate"` with `candidate` set to a **new** directory whose parent already exists; without an argument it creates `contracts/policy/target/testnet-candidate`. The preparation pins raw source to [private main `0059f20c`](https://github.com/brianzilla/orbit/commit/0059f20c593ba5e44053eebe34253a8f193e2093), then applies exact replacements for the constructor guard, Testnet passphrase, test module and distinct package identity. It preserves the original release inputs and dependency graph. The Testnet candidate has no non-hybrid or non-Testnet constructor path.

Build each crate with installed Rust 1.97.1 (`wasm32v1-none`) and Stellar CLI 30.0.1, the existing lockfile and populated cache. Invoke `stellar contract build --locked --manifest-path Cargo.toml` from each crate's own directory, with `CARGO_NET_OFFLINE=true`. Use separate fresh `CARGO_TARGET_DIR` values for the offline and candidate builds; do not reuse a package output or use an inherited target directory. The default artifact is `bagle_spending_policy.wasm` and the candidate artifact is `bagle_spending_policy_testnet.wasm`. Set `BAGLE_POLICY_TEST_WASM` and `BAGLE_TESTNET_POLICY_WASM` to their absolute paths. Confirm that the former still hashes to `d1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac`. Run the constructor matrix against both real CLI outputs:

```sh
cargo +1.97.1 test --locked --offline --manifest-path "$candidate/Cargo.toml" --lib testnet_constructor_native
cargo +1.97.1 test --locked --offline --manifest-path "$candidate/Cargo.toml" --lib constructor_real_wasm
```

After independently reviewing the exact candidate executable and those results, set `BAGLE_REVIEWED_TESTNET_WASM_SHA256` from the review, then run:

```sh
node --test platform/spending/preflight/preflight.test.mjs platform/spending/preflight/testnet.test.mjs
```

These are local candidate checks, not a Testnet authorization or observation.
