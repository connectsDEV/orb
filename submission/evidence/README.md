# Bagle Game Kit evidence

## Verified Stellar Testnet transactions

**Testnet verified — historical creator split.** A Detention buyer certified a meeting, not a vote. The certification atomically paid the author **80,000 test stroops (0.008 test XLM)** and the artist **20,000 (0.002 test XLM)**. See [the creator split case](creator-split.md) for the signed receipt, transaction links, scope of independent corroboration and checks you can run without keys. Free play does not repeat the payment. This payment is not evidence for any direction below.

## Spicy and Wild evidence

**Local exercise** means the bundled offline checks reproduce the stated result and refusal. **Testnet observed — partial** would mean some live effects were observed but the full claim or independent audit is missing. **Testnet verified** requires independent corroboration of the whole stated claim. All seven directions below are local exercises; none has a verified Testnet result here.

From the unpacked workspace root, follow setup in `entry/README.md` and run `node entry/check.mjs`. In the browser workspace, the same groups appear under **Verify**. Each case says what to look for and what the local result cannot prove.

### Spicy

| Direction and case | Creator outcome | Proof level | Local Verify group | Missing proof |
|---|---|---|---|---|
| [Sponsor routes](sponsor-routes.md) | Attribute sponsorship to the right room inside one pool. | Local exercise | Deposits, approval and fleet | Testnet credits, scoped release and independent balance reconciliation. |
| [Hybrid approval](hybrid-approval.md) | Require a second approval before changing a spending cap. | Local exercise | Deposits, approval and fleet | Testnet account enforcement, coapproval and rotation, separately scoped signers and fee payer. |
| [Shared fleet](shared-fleet.md) | Change enrolled badge issuers together without moving a pinned one. | Local exercise | Deposits, approval and fleet | Independent Testnet activation and rollback checks with unchanged inventory and controls. |
| [Confidential wallet](confidential-wallet.md) | Let a scoped auditor reconcile two holders without giving it spending capability. | Local exercise | Confidential wallet | A provisioned Testnet wallet lifecycle, independently matched public history and separate private audit. |

### Wild

| Direction and case | Creator outcome | Proof level | Local Verify group | Missing proof |
|---|---|---|---|---|
| [Metered play](metered-play.md) | Authorize a metered decision in steps and stop late output from acting. | Local exercise | Metering and markets | Actual measured generation, permitted incremental settlement and an independent payer and refund check. |
| [Sponsor treasury](sponsor-treasury.md) | Authorize bounded sponsor jobs and hold uncertain delivery instead of resending. | Local exercise | Sponsor treasury | Independently verified effects for each job and each rail, with actual usable credit where applicable. |
| [Guarded markets](guarded-markets.md) | Match capacity or a qualified policy to a job, paying only for reconciled service. | Local exercise | Metering and markets | Controlled Testnet execution with matched service evidence; independent supply and demand are separate. |
