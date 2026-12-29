# Seasonal badge fleet (unaudited, offline)

Give each project its own inventory and let its creator choose whether a new seasonal badge issuer follows shared releases. Badges are presentation-only: they cannot unlock play, settle a purchase, change rules, certify a result or move value. This exercise uses fictional principals and a local Soroban host only. It grants no deployment, credential, payment, testnet or disclosure authority.

## Creator and operator interface

Use the Soroban SDK clients `BadgeFactoryClient` and `BadgeClient` from `bagle-badge-fleet`. These clients invoke the same public entry points in the contract Wasm specifications. Constructor arguments are `FleetRoles { issuer, reviewer, operator }` and the uploaded Classic Wasm hash; use distinct offline principals. Pin the factory itself to its Wasm. The factory owns a CAP-85 executable entry `seasonal-badges`, initially pointing to Classic; it never has custody or verifier authority.

1. The **issuer** calls `register_project(project, creator)` for each project. Only that project's **creator** can then call `create_enrolled(project, salt, epoch)` or `create_pinned(project, salt)`. Obtain the current epoch from `active()` immediately before authorizing enrollment. A stale epoch is refused even if a rollback restored the same hash. A salt can be used only once within a project, across both modes. Pinned issuers always use the original Classic hash, including when created during a release. `set_project_open` lets a creator stop or resume new issuer creation and awards by existing issuers in that project. If the project has enrolled issuers, its Stop also blocks forward releases of the shared tag until the creator reopens it; it does not detach those issuers.
2. For each open issuer, the creator can `award(player, badge)` once for a given player and badge. The issuer checks both project and fleet Stop before writing. Players can still read and equip badges they already own while issuance is stopped. Read `issuer`, `presentation`, `owns` and `equipped` without authority. Classic and Foil are separately compiled executables with different presentations and one bidirectionally compatible inventory schema.
3. Check the source, compatibility and provenance of the proposed nonfinancial badge Wasm. The **issuer** calls `propose(base_epoch, { hash, version }, expires_at)`, binding one uploaded candidate to the current epoch, next version and an exclusive ledger expiry. The factory creates a disposable issuer on the separate `badge-rehearsal` tag, writes old inventory, then points only that tag at the candidate. The **operator** calls `rehearse_forward(id)` (read old inventory, write and equip new inventory, restore the rehearsal tag), then `rehearse_backward(id)` (use inventory from both versions under the prior executable). `pending()` shows the exact release, probe and phase. The rehearsal samples both directions; it does not establish that unreviewed code is safe or general schema migrations will work.
4. After reviewing the exact hash and rehearsal, the **reviewer** calls `review(id, hash)`. The **operator** calls `activate(id, hash)` before expiry, provided no enrolled project is stopped. This writes the single live tag; no live issuer instance is rewritten. New opt-ins start on the new code. Either the **issuer** or **operator** can independently call `set_stopped(actor, true)` to block new issuers, existing awards and release progression; only the **issuer** can resume fleet-wide activity with `set_stopped(actor, false)`. The issuer can `cancel(id)` to discard an expired, incompatible or withdrawn proposal. Stop does not block cancel or emergency rollback.
5. The **issuer and operator** authorize `rollback(id, expected_active)` together. This restores the last activation's prior hash once; if another proposal is pending, cancel it first. This is executable rollback, not restoration of issuer data. Test both old and new badge ownership and equipping. Issuer addresses and their external references remain the same.

This fixture does not qualify archiving, operational recovery, fee sizing, untrusted issuer code or an external network. A real deployment would need a separate authorization and a plan to keep or restore the tag, both executable hashes, instances and persistent inventory.

## Reproduce on the local host

From the repository root with Rust 1.97.1 (including `wasm32v1-none`), Stellar CLI 30.0.1 and Node 26.13.1 already present. The manifests pin Soroban SDK 30.1.0. Use the existing offline cargo cache and place the pinned `stellar` and selected Rust tools on `PATH`. Example shell commands:

```sh
export CARGO_NET_OFFLINE=true RUSTUP_TOOLCHAIN=1.97.1
cargo test --locked --manifest-path contracts/verdict/Cargo.toml
cargo test --locked --manifest-path contracts/fleet/Cargo.toml

stellar contract build --manifest-path contracts/verdict/Cargo.toml --locked --out-dir artifacts/fleet/verdict
stellar contract build --manifest-path contracts/fleet/Cargo.toml --locked --out-dir artifacts/fleet/factory
stellar contract build --manifest-path contracts/fleet/Cargo.toml --locked --no-default-features --features badge-v1 --out-dir artifacts/fleet/classic
stellar contract build --manifest-path contracts/fleet/Cargo.toml --locked --no-default-features --features badge-v2 --out-dir artifacts/fleet/foil

export BAGLE_VERDICT_TEST_WASM="$PWD/artifacts/fleet/verdict/bagle_verdict.wasm"
export BAGLE_BADGE_V1_TEST_WASM="$PWD/artifacts/fleet/classic/bagle_badge_fleet.wasm"
export BAGLE_BADGE_V2_TEST_WASM="$PWD/artifacts/fleet/foil/bagle_badge_fleet.wasm"
cargo test --locked --manifest-path contracts/verdict/Cargo.toml
cargo test --locked --manifest-path contracts/fleet/Cargo.toml
# Native factory; real badge and verifier Wasms are still mandatory here.
cargo test --locked --manifest-path contracts/fleet/Cargo.toml --test fleet one_tag_switch_and_rollback_preserve_inventory_and_controls -- --ignored --exact

export BAGLE_FLEET_TEST_WASM="$PWD/artifacts/fleet/factory/bagle_badge_fleet.wasm"
# Same factory exercise with all Wasms, joined to one live Beacon room.
node --test platform/fleet/room.test.mjs
```

The native default tests cover inventory authority; the fleet exercise is explicitly ignored by default because it requires the real Wasm artifacts. The standalone all-Wasm Soroban exercise also runs via the same `cargo test … --ignored --exact` command after setting `BAGLE_FLEET_TEST_WASM`. The room test runs that exact exercise, pausing it at baseline, active Foil and restored Classic to drive the same room's public turns. It needs no external endpoint or service. SDK-scoped synthetic authorizations test the contract gates without wallet keys or signing. The exercise distinguishes a raw `ExternalRef` from a pin, reads the real protocol tag entry, verifies an existing sealed verdict and rejects an altered result through the pinned verifier, and settles exactly once to the original recipients in the local host's native asset fixture after rollback.
