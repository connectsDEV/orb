# Local channel fixture

`bagle-metering-host` executes the pinned, unaudited Stellar channel Wasm in Soroban SDK 30.1.0 testutils. It uses the test-network ID for SDK interoperability, but has no RPC or access to that network. A host process opens at most one channel. Two local classic accounts and the native Stellar Asset Contract hold exactly 100 simulated stroops in total, with no reserves or fees. The process never signs a voucher or transaction.

From the repository root, with Rust 1.97.1 and the locked dependencies cached locally:

```sh
export BAGLE_CHANNEL_WASM="$PWD/artifacts/channel-25dea1b/target/wasm32v1-none/release/channel.wasm"
cargo +1.97.1 build --offline --locked --manifest-path contracts/metering-host/Cargo.toml
cargo +1.97.1 test --offline --locked --manifest-path contracts/metering-host/Cargo.toml --test protocol
```

Use an absolute artifact path for tests. The debug binary is `contracts/metering-host/target/debug/bagle-metering-host` (add `.exe` on Windows), unless `CARGO_TARGET_DIR` overrides that location. Startup refuses missing bytes or any SHA-256 other than `4a4b2eabfd2c1ad4c294052ebc743426c09cdfde4de8439fc1256856acd3711a`.

Send one JSON object per stdin line and read one stdout JSON response per line. EOF discards the in-memory ledger.

| Request | Response |
| --- | --- |
| `{"op":"open","key":"<32-byte public key hex>"}` | `channel` (fixture C address), `recipient` and `funder` (G addresses), `currency` (native test-network SAC C address), `balance` (`"100"`) |
| `{"op":"prepare","amount":"20"}` | `bytes`: lowercase hex of the raw Wasm `prepare_commitment` bytes |
| `{"op":"state"}` | `balance`, `paid`, `returned` (decimal strings from token balances), `closed` (boolean from on-ledger instance storage) |
| `{"op":"close","amount":"35","signature":"<64-byte voucher signature hex>"}` | The same fields as `state`, after invoking the real Wasm close with local recipient source-account authorization |
| `{"op":"getter","name":"balance"}` | `xdr`: standard Base64 of the Wasm getter's `ScVal`; allowed getters are `balance`, `refund_waiting_period`, `token`, `from`, `to` |
| `{"op":"ledger"}` | `sequence` (number) and `instance` (standard Base64 of the channel instance's `LedgerEntryData` XDR) |

Amounts are cumulative canonical decimal strings from `"0"` through `"100"`. Malformed requests, a duplicate open, an invalid voucher or a repeated close yield `{"error":"refused"}` without shutting down the process. The host prints no request inputs to logs. The SDK caller supplies the authorized disposable synthetic voucher for a positive close and independently inspects payout and return; this binary is not live settlement evidence.
