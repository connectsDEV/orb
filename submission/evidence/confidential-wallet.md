# Reconcile confidential balances with a scoped auditor

**Spicy · Local exercise.** A creator lets two holders deposit, merge, transfer and withdraw in a wallet fixture, then asks a view-only auditor to reconcile their balances without granting it spending authority.

**Entry simulator.** In `entry/wallet.mjs`, the separately scoped auditor authenticated **three AES-256-GCM-encrypted transfer amounts** and replayed **10 synthetic events** to reconcile both holders’ receiving and spendable balances. It refused a wrong audit key, tampered or incomplete captures, an unrelated scope, and attempts to spend as the auditor or beyond a holder’s spendable balance. The trusted process sees plaintext; holder identities, event order and boundary amounts remain visible. This is not a browser, chain, ZK wallet or token-contract check.

**Separate browser comparison.** The provisioned local contract lab is not the entry simulator and is not part of the unpacked check. Its fixture uses browser proofs against local Wasm, with synthetic ledger coordinates and simulated authorization. Its fixed schedule starts with a 100-unit deposit, transfers 37 and withdraws 12. Reload reconstructs 63 and 25 spendable units with zero receiving balances, then a separate view-only profile compares the result. The lab checks transfer and withdrawal replay, wrong key and auditor spending refusal. Its non-ZK UltraHonk verifier is not a privacy guarantee.

**Reproduce the entry result.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, then run `node entry/check.mjs`. In **Verify → Confidential wallet**, find **Confidential creator wallet** and compare the three authenticated amounts, ten-event replay and refusal list.

**Not yet proved on Testnet.** The browser path needs a separately provisioned token, registry, verifier, reviewed artifacts and holder consents, with independent proof of the actual transactions. Matching public history does not verify the private balances: both holder results and a separate approved auditor view must reconcile to that history. Addresses and deposit and withdrawal amounts remain visible. No private openings, witnesses or audit credentials are needed to reproduce the entry check.

[Back to the evidence index](README.md)
