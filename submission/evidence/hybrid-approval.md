# Require coapproval to change a spending cap

**Spicy · Local exercise.** An administrator proposes a spending policy change, an ML-DSA-65 key coapproves it, and the account enforces the resulting cap.

The fixture behind `entry/policy.mjs` changed the daily cap **50 → 80 → 70** asset units through revision 4, with key rotation between the changes and proof of possession of the replacement key. The matching local Wasm account settled 60 units to its merchant under the raised cap, then 10 under the revised cap, **70 asset units** in total.

**Refusal.** Without coapproval, the initial cap stayed at 50 and the 60-unit spend was denied. The fixture also denied a spend above the raised cap, a change signed by the retired key, and a change after Stop. After the 60-unit spend and the move to a 70-unit daily cap, an additional 11 was denied while 10 was accepted.

**Reproduce.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, then run `node entry/check.mjs`. In **Verify → Deposits, approval and fleet**, find **Hybrid ML-DSA-65 coapproval** and compare the cap sequence, merchant total, and recorded refusals.

**Not yet proved on Testnet.** This used ephemeral fixture keys, SDK-scoped administrator authority and a local Stellar Asset Contract. The fee exposure is synthetic. There was no network transaction signature or independently verified smart-account policy change. A live exercise would need matching policy, permit and merchant state, rotation and refusal records, and separate evidence for the approved passkey or policy signer and fee sponsor. It is not a claim of quantum safety for Stellar transactions.

[Back to the evidence index](README.md)
