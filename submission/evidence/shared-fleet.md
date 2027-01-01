# Update and roll back enrolled badge issuers

**Spicy · Local exercise.** A creator opts badge issuers into a shared release, while another issuer stays pinned to its own code. An authorized factory operator changes the shared presentation and can roll it back without clearing inventory.

In `entry/policy.mjs`, the all-Wasm local check compared artifacts and inventory on both sides of the change. Two enrolled issuers followed the shared tag from **epoch 0 classic → epoch 1 foil → epoch 2 classic**. An issuer enrolled after the update started on foil and also followed the rollback. The pinned control stayed classic. Old and new badges remained after rollback, and the checked rules, payment and verifier controls stayed unchanged.

**Refusal.** The local factory denied an otherwise eligible activation by the wrong principal; the shared tag was still at epoch 0 and the issuers were still classic.

**Reproduce.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, then run `node entry/check.mjs`. In **Verify → Deposits, approval and fleet**, find **Opt-in fleet update**. Look for the matched all-Wasm comparison, the epochs, the pinned control and the denied activation.

**Not yet proved on Testnet.** These are local Protocol 30 observations with synthetic SDK authority and presentation-only badges. There was no network deployment or fee. An independently verified Testnet result would need actual factory and issuer code identities, authorized activation and rollback receipts, and ledger state cuts showing the expected enrolled, new and pinned issuer behavior, preserved inventory and unchanged controls. A matched serialized snapshot alone is not inclusion proof.

[Back to the evidence index](README.md)
