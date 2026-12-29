# Offline fleet audit (#142)

Run the existing [#121 fleet exercise](../README.md) to capture observations from its real Protocol 30 Soroban host. This is unaudited local evidence, not testnet evidence. The reader never submits, signs, calls an endpoint, reads credentials or opens the operation gate. It does not accept a testnet source, establish the origin of an arbitrary JSON file, or issue an independent on-chain verdict.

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
