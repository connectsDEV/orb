# Guard compute and qualified-agent markets

**Wild · Local exercise.** A creator requests a bounded service, compares a matched direct quote, then reconciles what was actually delivered in a controlled local Wasm host. The two fixture markets check different kinds of service. All prices and settlements below are **nonredeemable fixture units**, not XLM or dollars; the direct quotes are counterfactual.

| Market | Observed local result | Refusal |
|---|---|---|
| Compute | The fixture meter observed **three service units**. Buyers paid and suppliers earned 117 nonredeemable units against 150 for equivalent direct service. Seven reserved capacity units were released from interrupted or unavailable work, and one order was unfilled. | Incomplete or stale prices, mismatching service evidence and duplicate confirmation were rejected. The stale-price check left the order pending with no exposure held. |
| Qualified agents | **One of two commitments completed** through the game’s room path. The completed service paid and earned 39 units, the same as the matched direct quote. A missed commitment fell back without a paid leg and returned 41; withdrawal returned 39, and a separate dispute case held 39. | The host refused unsafe prices and duplicate settlement. A withdrawn permit produced no paid leg. |

**Reproduce.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, then run `node entry/check.mjs`. In **Verify → Metering and markets**, find **Guarded compute and qualified-agent markets**, from `entry/services.mjs`. Compare the measured service and settlement values independently of the qualified commitment count and the refusal paths.

**Not yet proved on Testnet.** The local host uses bundled actors, price fixtures and policy commitments. A controlled Testnet run would need approved project and contract identities, independent ledger readback and reconciliation against measured service for each market, including rejected actions and unchanged state. A controlled nonredeemable settlement would still not establish real supply, buyer demand, independent agent qualification, commercial rights or customer spend.

[Back to the evidence index](README.md)
