# Hybrid smart-account preflight (#141)

This private, read-only operator tool independently checks a proposed hybrid account against the existing #120 offline Wasm and public spending operator output. It opens no registry, contacts no network, and does not load the contract into a host, verify approval signatures, assemble transactions or authorize a run. An `offline-binding-checked` result is not a testnet result. #114 still allows **zero** external asset, fee and USD exposure.

## Check trusted local evidence

Use Node 26.13.1 or later and the existing locked Stellar SDK in `tools/stellar`. Supply three trusted local files:

- **`review.json`** is prepared independently by the reviewer. It contains `networkId`, `wasmSha256`, `bindingSha256` and `ceilings`. Use the exact `OFFLINE_NETWORK_ID` exported by `@bagle/spending-policy` to review #120, or the exact `TESTNET_NETWORK_ID` exported here to test candidate eligibility. No aliases, URL or other Stellar network are accepted. Pin the lowercase SHA-256 of the reviewed Wasm and the literal UTF-8 binding file bytes; do not regenerate the pins from a replacement artifact. `ceilings` has `maximumTotal`, `maximumDaily` (asset base units), `perResourceFee`, `perInclusionFee` and `totalFees` (stroops), all canonical unsigned decimal strings. These are synthetic review bounds, not a grant or fee quote.
- **`policy.wasm`** is the actual output of the locked Stellar CLI build, not source, a detached ABI or a hash string. The known baseline is the [reviewed #120 output](https://github.com/brianzilla/orbit/issues/120#issuecomment-8178973253), SHA-256 `d1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac`.
- **`binding.json`** is `{ wasmSha256, registryId, approvedDigest, policy, plan, proposal }`. Produce it from an isolated **genesis-revision** hybrid fixture via the [supported spending operator](../README.md): copy `registry.id`, the `approvedDigest` and `policy` passed to `registry.openPolicy`, the exact `book.proposeHybridChange(...)` result for a budget change, and the exact `book.authorize(...)` public plan for a direct transfer under the starting limits, after the existing consent, fee, transaction-source and reservation steps. Do not call `approveHybridChange`; the proposal and relay selector need no signatures. Keep the plan and proposal objects intact, include the reviewed Wasm digest, and never include keys other than the configured public key, signatures, assertions, credentials, receipts or personal material. Exporting the plan in the fixture marks its obligation unknown there; do not fake a reconciliation to reset it.

```sh
node platform/spending/preflight/cli.mjs review.json policy.wasm binding.json
```

Exit 0 means offline binding checked and testnet held; exit 1 is a refusal. Integrators with trusted in-memory data can call `preflightHybridAccount({ review, wasm, bindingJson })` from `index.mjs`; pass raw `Uint8Array` inputs for Wasm and UTF-8 JSON. There is no `ready-to-run` status. The independent reviewer checks provenance outside the tool: SHA-256 binds the supplied bytes but does not authenticate the reviewer or assign human authority. The tool checks distinct chain principals, not whether distinct people actually control them. It checks the declared ceilings and one fixture plan, not live balances, current time or cumulative exposure across a run.

## What still holds testnet

The embedded ABI is checked, but does not prove what the executable does. The pinned #120 constructor refuses hybrid construction outside the offline fixture, and the operator computes its V2 preimage on that same offline network. Renaming the target, substituting bindings, or self-pinning a different executable cannot clear the hold. A separately reviewed executable and operator binding for **exact Stellar Testnet**, with fresh byte pins and independent network-guard evidence (including rejection of wrong networks), are required. No changes to either offline implementation are made here.

Before any operation, #141 also requires the dated exact owner decision tied to the reviewed revision, executable and parameter hashes, endpoint/reset anchor, operations and transaction types, separated accounts and recipients, test asset, run count, all ceilings, consent, operator, expiry, abort/unknown handling, teardown, retention, disclosure and rights/regulatory review. A supported testnet path must enforce durable obligation reservation and cumulative limits, deny scope substitution/replay/racing reservations, and hold unknown delivery against exposure without blind retries. After authorization and operation, independent testnet evidence must show the missing and accepted co-approval cases, changed enforcement and excess refusal, protected rotation/recovery/upgrade, and limited-signer, passkey and sponsored-fee behavior. Neither the offline plan nor this check proves any of those live results or account-wide quantum safety.

## Scoped verification

With the trusted CLI build described in [spending policy verification](../README.md#local-verification), run from the repository root:

```sh
BAGLE_POLICY_TEST_WASM="$PWD/contracts/policy/target/wasm32v1-none/release/bagle_spending_policy.wasm" \
  node --test platform/spending/preflight/preflight.test.mjs
```

The tests use the real #120 executable; a missing path fails rather than silently skipping the artifact. They read genuine unsigned fixture output through the existing operator and exercise local substitutions only.
