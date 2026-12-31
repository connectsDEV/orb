# Offline fleet audit (#142)

Run the existing [#121 fleet exercise](../README.md) to capture observations from its real Protocol 30 Soroban host. This is unaudited local evidence, not Testnet evidence. The local `verify.mjs` reader never submits, signs, calls an endpoint, reads credentials or opens the operation gate. It does not accept a Testnet source, establish the origin of an arbitrary JSON file, or issue an independent on-chain verdict. The separate Testnet state reader is described below.

## Rehearse dispatch without sending

`openFleetDispatch` in [dispatch.mjs](../dispatch.mjs) uses a separate local SQLite book for one synthetic factory policy. The owner approves one action; signer and fee payer consent separately, with a reviewer for activation or issuer for rollback. The operator reserves and simulates dispatch. Stop before dispatch prevents it. After dispatch, retain the unknown and its full fee exposure across restarts; look it up instead of sending again.

Use `attestFleetCapture` with an independent auditor and the verified all-Wasm observations below, then reconcile as operator. Confirm activation before reserving rollback for the same release. The release ID is a synthetic reference, not a proposal ID observed on-chain. The capture replays selected cuts; it does not show the book operating the host. Fee units are nonredeemable and asset and USD exposure are zero.

## Capture and compare

From the repository root in a POSIX shell, with Rust 1.97.1 (`wasm32v1-none`), Stellar CLI 30.0.1, Node 26.13.1 and the existing Cargo cache. No installation or network access is needed. The manifests pin Soroban SDK 30.1.0.

```sh
export CARGO_NET_OFFLINE=true RUSTUP_TOOLCHAIN=1.97.1
unset BAGLE_FLEET_TEST_WASM BAGLE_FLEET_ROOM_CHECKPOINTS

stellar contract build --manifest-path contracts/verdict/Cargo.toml --locked --out-dir artifacts/fleet/verdict
stellar contract build --manifest-path contracts/fleet/Cargo.toml --locked --out-dir artifacts/fleet/factory
stellar contract build --manifest-path contracts/fleet/Cargo.toml --locked --no-default-features --features badge-v1 --out-dir artifacts/fleet/classic
stellar contract build --manifest-path contracts/fleet/Cargo.toml --locked --no-default-features --features badge-v2 --out-dir artifacts/fleet/foil

export BAGLE_VERDICT_TEST_WASM="$PWD/artifacts/fleet/verdict/bagle_verdict.wasm"
export BAGLE_BADGE_V1_TEST_WASM="$PWD/artifacts/fleet/classic/bagle_badge_fleet.wasm"
export BAGLE_BADGE_V2_TEST_WASM="$PWD/artifacts/fleet/foil/bagle_badge_fleet.wasm"

# Native factory; Classic, Foil and verdict still execute as real Wasm.
export BAGLE_FLEET_AUDIT_OUT="$PWD/artifacts/fleet/native-observations.json"
cargo test --locked --manifest-path contracts/fleet/Cargo.toml --test fleet one_tag_switch_and_rollback_preserve_inventory_and_controls -- --ignored --exact
node platform/fleet/audit/verify.mjs "$BAGLE_FLEET_AUDIT_OUT" "$BAGLE_BADGE_V1_TEST_WASM" "$BAGLE_BADGE_V2_TEST_WASM" "$BAGLE_VERDICT_TEST_WASM"

# All Wasm. The existing room bridge drives a single Beacon match through the checkpoints.
export BAGLE_FLEET_TEST_WASM="$PWD/artifacts/fleet/factory/bagle_badge_fleet.wasm"
export BAGLE_FLEET_AUDIT_OUT="$PWD/artifacts/fleet/wasm-observations.json"
node --test platform/fleet/room.test.mjs
node platform/fleet/audit/verify.mjs "$BAGLE_FLEET_AUDIT_OUT" "$BAGLE_BADGE_V1_TEST_WASM" "$BAGLE_BADGE_V2_TEST_WASM" "$BAGLE_VERDICT_TEST_WASM" "$BAGLE_FLEET_TEST_WASM"
node --test platform/fleet/audit/verify.test.mjs
```

Use a new **absolute** output path for each run; the host will not overwrite a prior capture. Leave `BAGLE_FLEET_AUDIT_OUT` unset to run #121 without writing a capture. Use the JSON only from a successful exercise; for the joined run, the host JSON does not include Beacon's final turn. Keep the successful room test separately as evidence for live local game rules. Set the same artifact variables and select the existing native capture to run the verifier tests against native mode instead.

`verifyFleetCapture(observations, { classic, foil, verdict, factory? })` is the equivalent read-only Node interface. Inputs are parsed observations and local Wasm paths, with `factory` omitted only in native mode. A match always reports `testnet: not-verified` and `operation: held`; mismatch or missing evidence throws (CLI exit 1). The verifier computes SHA-256 separately from the host and compares it to the observed executable hashes, not filenames. Compare the exact candidate bytes separately to the [reviewed #121 executable pins](https://github.com/brianzilla/orbit/issues/121#issuecomment-8179215895) when claiming reproduction of that candidate.

The report compares snapshots before and after the ineligible principal's attempt, after the release and new awards, and immediately after rollback, before the separate re-equip probes can change any selection. It records both existing opt-ins, the late opt-in before its first award, and the pinned issuer; each observation includes its raw executable, resolved hash, presentation and inventory. The controls include the sealed match and pinned verifier configuration digests, accepted outcome and changed-outcome refusal, and the same balances before/during/after the fleet changes. The original match's local control settlement follows rollback; its split is checked separately. No proof, witness, key material or synthetic transaction receipt is emitted.

Testnet remains held. A separately reviewed exact owner decision, authorized operating interface with durable reservation and limits, redacted testnet observations, and independent corroboration of the release and rollback are still required. Re-running or relabeling this capture cannot satisfy those requirements.

## Inspect serialized Testnet state offline

The private `testnet.mjs` operator reads saved files only. It uses the existing [Kit SDK lock](../../../kit/package-lock.json) (`@stellar/stellar-sdk` 17.4.0, base/XDR entrypoint), the [locked fleet contract](../../../contracts/fleet/Cargo.lock) (Soroban SDK 30.1.0, host 30.0.1, Stellar XDR 30.0.0), and the storage types in [factory.rs](../../../contracts/fleet/src/factory.rs) and [badge.rs](../../../contracts/fleet/src/badge.rs). The [reviewed #121 executable hashes](https://github.com/brianzilla/orbit/issues/121#issuecomment-8179215895) identify local comparators, not deployed instances or owner approval.

```sh
node platform/fleet/audit/testnet.mjs keys plan.json
node platform/fleet/audit/testnet.mjs cut pins.json reviewed reviewed.json
node platform/fleet/audit/testnet.mjs compare pins.json reviewed.json activated.json rolled-back.json
node --test platform/fleet/audit/testnet.test.mjs
```

Prepare the pins separately from the capture files. The JSON plan uses the following fields:

| Field | Expected value |
| --- | --- |
| `format` | `bagle/fleet-testnet-pins/v1` |
| `factory` | `{id, wasmHash}`: factory contract StrKey and expected executable SHA-256 |
| `baselineHash`, `candidateHash` | Distinct lowercase Wasm SHA-256 hex digests for Classic version 1 and Foil version 2 |
| `releaseId`, `baseEpoch` | Reviewed proposal ID and starting epoch from the separate candidate record |
| `review` | `{expiresAt, probe}`: proposal expiration ledger sequence and reviewed probe contract StrKey |
| `issuers` | `{a, b, pinned, late}`: each `{id, project, creator}` with contract StrKey, 32-byte lowercase project hex and account or contract StrKey. A and B are distinct enrolled projects; pinned belongs to A and late belongs to B. |
| `inventory` | `{player, prior, next, other}`: player StrKey and three distinct symbols. A, B and pinned initially own and select `prior`; only B also owns `other`. At the activated and rolled-back cuts A, B and late own and select `next`, while prior ownership, B's other badge and the pinned issuer's selection are preserved. |
| `cuts` | Omit for `keys` planning. For intake, add independently corroborated `{sequence, hash}` pins for `reviewed`, then `activated`, then `rolledBack` as available. An individual `cut` requires pins only up through that cut. `compare` requires all three, in strictly increasing ledgers. Use cuts from the same Testnet reset period. |

Each capture file is an object with these exact fields, using the serialized Base64 variant of the [RPC ledger entry format](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getLedgerEntries):

- `format`: `bagle/fleet-testnet-state/v1`
- `network`: `{passphrase}` from `getNetwork`
- `ledger`: `{id, sequence, headerXdr}` from `getLatestLedger` at the same cut. Keep the raw `LedgerHeader` XDR, not decoded JSON or any transaction metadata.
- `request`: `{keys}` from the archived `getLedgerEntries` request. `keys` above outputs this object. Keep the whole requested set even when some keys did not return entries.
- `snapshot`: `{latestLedger, entries}` from a single response to that request. Keep each row's `key`, `xdr` (`LedgerEntryData`), `lastModifiedLedgerSeq` and `liveUntilLedgerSeq`. Do not combine responses from different ledger cuts; omit neither coordinates nor returned rows.

The reviewed cut is the still-open proposal before activation, with the exact proposal counter and no rollback record. The activated cut includes the late instance and its new award; the rollback cut is the state before any re-equip probe. The intake compares the header hash and Protocol 30 with the independent cut, checks the pinned factory and actual Wasm bytes, decodes each issuer's raw executable, and resolves the enrolled instances through the factory's persistent `SCV_EXECUTABLE_TAG` entry. It checks the reviewed candidate, active epochs, matching rollback record and its disappearance, two project enrollments, the late issuer and the direct-Wasm outsider. Named awards cannot predate their issuers, new writes must be within the activation window, and selection cannot predate the selected award. Transactions may share a ledger. Comparing all three cuts also requires unchanged modification ledgers for inventory that should persist, including selections through rollback. An omitted RPC result is not proof of absence. Missing, stale, malformed and mismatched inputs fail closed. The Node API exposes `fleetTestnetKeys`, `observeFleetTestnetCut` and `verifyFleetTestnetState`; the latter two take serialized JSON strings or bytes for captures.

A matched state intake does **not** authenticate the input source, prove the state belongs to the header, establish transaction inclusion or authorization, or show what happened between cuts. In particular, it does not prove a denied transaction, exact late enrollment-to-award ordering, behavior under the Wasms, or unchanged game rules, payment or verifier behavior. These need separate corroboration. The result always reports `testnet: not-verified`, `inclusion: not-verified` and `operation: held`. There is no connection to the local synthetic reservation book, dispatch, signing, an external endpoint or a release gate.
