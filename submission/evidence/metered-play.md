# Meter a game decision and enforce Stop

**Wild · Local exercise.** A sponsor authorizes a metered decision in increments while the room retains authority over whether the result acts.

In `entry/services.mjs`, the first two authorizations reached **20 then 35 cumulative simulated stroops**. An interrupted authorization retained a 20-stroop hold until recovery. Independent fixture readback resolved one initially unknown room effect as applied, without another submission. The local channel began at 100 simulated stroops and closed at **41 paid, 59 returned**.

**Refusal.** The room rejected a stale result and did not submit the response received after Stop. Free play still worked. The local channel also refused a credential for an earlier increment when presented for continuation and an outdated credential when presented at close.

**Reproduce.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, including the separately built pinned channel Wasm. Run `node entry/check.mjs` and look in **Verify → Metering and markets** for **Streaming incremental MPP**. Compare the increment amounts, recovered game effect, channel split and refusals.

**Not yet proved on Testnet.** This used a local SDK, testutils ledger, disposable vouchers and an in-process RPC shim. Authorization deltas do not establish real generation, an invoice or payer spend. Live proof would need measured incremental service during one approved generation, a confirmed room effect and interruption/Stop behavior, plus an independently reconciled channel close, actual payer return and fees. The fixture’s 41/59 split is not a prediction of those amounts.

[Back to the evidence index](README.md)
