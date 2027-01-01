# Attribute sponsorship to the right room

**Spicy · Local exercise.** A creator assigns sponsors to room routes. Each sponsor obtains its own deposit reference, and the operator audits each room’s credit without creating a separate pool per sponsor.

In the entry fixture, two distinct W-address references shared one pool. The route audit in `entry/policy.mjs` credited **1,000 simulated stroops** to the `north` room in the spring campaign and **500** to `south` in the summer campaign. The fictional pool went from 25 to 1,525; no credit was left unattributed in the audited cut. The deposit phase did not exercise a release.

**Refusal.** The local route book rejected a deposit submitted for the other room, a mismatched event tag, and a replay of the accepted transaction and event coordinates. The wrong-tag capture was deliberately included among the approved fixture inputs, so the rejection tested routing rather than a missing digest.

**Reproduce.** From the unpacked workspace root, follow the offline dependency and native build setup in `entry/README.md`, then run `node entry/check.mjs`. In **Verify → Deposits, approval and fleet**, find **W-address deposits** and compare the two credits, the matching allocation and balance audit, and the three refusals.

**Not yet proved on Testnet.** The input is unsigned synthetic Stellar XDR with fictional balances. No deposit, release, RPC check or fee payment happened. A live check would need independently matched deposits and a scoped release, per-route remaining balances, pool and recipient deltas, fees, and a refusal with state checked at the layer that enforced it. Unattributed funds would not become a room’s credit.

[Back to the evidence index](README.md)
