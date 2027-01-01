# Bound sponsor treasury actions and reconcile delivery

**Wild · Local exercise.** The treasury owner authorizes one exact obligation, the participants consent separately, and an operator reserves it before acting. The entry groups **five synthetic jobs** under sponsor treasury; one of those jobs, reserve replenishment, exercises three different rail fixtures. No real assets, fees or USD were spent.

## Reserve replenishment, by rail

All amounts here are local fixture principal subunits. All three fixtures abstained when the reserve was covered. After simulated dispatch, reopening kept delivery unknown; another rail could not take over. Pending evidence held the reservation until a matching spendable credit was checked. Unspendable credit, repeat dispatch and replacing terminal evidence were refused.

| Entry row | Observed local result and refusal | What remains unverified |
|---|---|---|
| **Sponsor reserve — CCTP V2** | Arc → Stellar: 1,000,000 → 10,000,000 in six- to seven-decimal fixture units. Refused wrong domain or forwarder bindings, altered recipient hook, nonzero protocol fee, inadequate trustline capacity and nonrepresentable remainder. | Current deployments, burn, attestation, forwarding and usable recipient credit with fees. |
| **Sponsor reserve — LayerZero OFT V2** | Stellar → Sepolia: 10,000,000 → 1,000,000,000,000,000,000. Wrong peer and dust fenced the lane. A separately approved return used the original operation after the 24-hour debit window; an additional rebalance hit the gross principal cap. | Actual peer and token settings, exact packet and send, delivery and fees on both networks. |
| **Sponsor reserve — Axelar ITS** | Stellar → Sepolia: 10,000,000 → 10,000,000. Refused wrong chain, token ID, manager, reset epoch and a shortfall larger than the fixture allows. | Actual deployment, token ID and managers, linked flow and usable credit with independently checked fees. |

## Four other jobs

| Entry row | Observed local result and refusal | What remains unverified |
|---|---|---|
| **External wallet scoped action** | One fixture action reconciled only after separate action consent and fee approval. A session-link proof could not authorize it; changed recipient, replay and missing fee approval were denied. | Real external wallet authorization for the exact action and a separate Stellar fee payer, not just login. |
| **Portable game achievement** | A completed local event recorded three points. A separately scoped fixture adapter credited the issued achievement once. Early, unissued and altered claims were refused; repeat credit changed nothing. | Actual issuer and current status, destination-side verification and no repeat reward there. |
| **Earned contributor share** | A preview pinned 10,000,000 Stellar fixture subunits. Restart preserved interruption, then pending became `fixture-received`. A changed destination, resend and duplicate settlement were denied. External delivery stayed held: no qualified rail. | A real approved obligation and payee, compatible rail and independently verified spendable receipt. |
| **Free-entry skill award** | The one pre-enrolled eligible first-place participant produced one reserved award. After reopening, fixture evidence moved held to credited for 10,000,000 ITS fixture subunits. Altered or duplicate results, an open dispute window, unresolved challenge and repeat dispatch were refused. | Independent legal, eligibility, fraud and operator review, and a compatible rail with proof of usable destination credit. No actual prize was awarded. |

**Reproduce.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, then run `node entry/check.mjs`. In **Verify → Sponsor treasury**, compare these rows from `entry/treasury.mjs` and **Treasury human limits**: an unused reservation could be cancelled after owner Stop survived reopen; an over-cap fee, stale evidence, absent or expired grant and missing or withdrawn consent were refused.

**Not yet proved on Testnet.** These are simulated journal and receipt checks, not cross-chain payments, external signers, an approved award or proof of real spend. Each rail and job needs its own evidence; a match in one cannot qualify another.

[Back to the evidence index](README.md)
