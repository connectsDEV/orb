# 13 — Bagle: AI teammates with private observations and a visible bill

21 December 2026. Exploration, not a product decision or working demo. See also [past rounds](04-winners.md) and [Otari/Peeblo research](12-otari-peeblo.md).

## Two invitations, different events

[Full Orbit](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) explicitly invites games and connecting tracks. [Ideas](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas) calls second/token inference over MPP channels a Wild idea, suggests agent merchant/budget controls, and lists Battleship and poker clones as frequent submissions. No track multiplier: working product is 30 and breaks ties. The separate [ZK Gaming brief](https://dorahacks.io/hackathon/stellar-hacks-zk-gaming/detail) directly named hidden information, private actions, fair resolution and verifiable computation. Its Game Studio requirement doesn't carry over.

[Full Orbit resources](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources) specifically warn that the listed Noir verifier doesn't yet hide inputs and point to Groth16 for hidden inputs. That's about the listed implementation, not all Noir. [Stellar's example](https://github.com/stellar/soroban-examples/tree/main/groth16_verifier) provides verification, not a ready-made game circuit. [X-Ray and Yardstick](https://developers.stellar.org/docs/build/apps/zk) provide host operations; a verifier doesn't make a public game state private.

## What shipped in prior competitions

[ZK Gaming official placements](https://dorahacks.io/hackathon/stellar-hacks-zk-gaming/winner). Mechanics from the projects, not independently rerun or statements about why the judges chose them.

| Place | Project | Design lesson |
|---|---|---|
| 1 | [Chickenz.io](https://github.com/AshFrancis/chickenz) replays the winning rounds in RISC Zero. | Keep the controls responsive. Verify at a natural break, not on every movement. |
| 2 | [xray.games](https://github.com/fredericrezeau/xray-games) verifies deterministic arcade challenges. | Pick a precise gameplay rule, not an entire language model, to verify. |
| 3 | [Stellar Poker](https://github.com/catmcgee/stellar-poker-cosnarks) combines shared dealing by an MPC committee with verification. | Who learns the secret and who checks the result are different problems. |
| 4 | [Cosmic Coders](https://github.com/Klorenn/Cosmic-Coder-) ties coding activity to an idle survival game. | The unusual interaction can be the hook. |
| 5 | [Oppia zkArcade](https://github.com/Oppia-Software-Labs/zkArcade) documents hidden board positions with Groth16. | Show a useful answer that doesn't disclose the underlying board. |

[Agents winners](https://dorahacks.io/hackathon/stellar-agents-x402-stripe-mpp/winner) included [Cards402](https://dorahacks.io/build/42819) (first, usable card), [CleverCon](https://dorahacks.io/build/42656) (second, specialist jobs under a budget) and [RenderGate](https://dorahacks.io/build/42807) (third, pay for a rendered result). Translate payment into a teammate's useful contribution. The announcements credit Ash Francis for first place in both rounds.

Close submissions, not awards: [Mafia-Duel](https://dorahacks.io/build/39892) describes commit–reveal night actions, not a persistent zero-knowledge secret. [Case Closed](https://dorahacks.io/build/39915) describes verified clues and accusations. [KO! 402](https://dorahacks.io/build/42384) advertises agents paying per combat move. [TokenOrbit](https://dorahacks.io/build/54452) describes on-chain token batches; [MeterTab](https://dorahacks.io/build/55342) describes MPP chunks and a final close. A cost counter or secret role alone is weak differentiation.

## Proposed experiment: two scouts, one rescue

In a small original co-op expedition, a human controls the last rescue drone. Two autonomous scouts explore independently. One radios “I saw a distress beacon in the eastern tunnels.” The other heard a report secondhand. The player can ask for proof of firsthand contact without publishing the scout's exact location or path. The proof permits committing the drone to that sector; the player still chooses how to complete the rescue. Make exact paths strategically private, e.g. the public radio is monitored by a rival team. Test first whether that choice is fun without the payment UI.

Define one narrow claim: in this match, this scout had an eligible sensor event for this sector during this round. A trusted game authority fixes a private event history with a public commitment before the challenge. A local prover uses the event and inclusion data privately. Bind the check to the match, scout, round, sector and recorded commitment, using a fixed approved rule and verification key. Soroban rejects the wrong sector, a stale round, or reuse of a consumed rescue authorization. Absence of proof means unverified, not false. Keep chat, hidden coordinates and raw observations off-chain. A small candidate space can still reveal the answer by inference; limit challenges and keep several plausible routes.

This verifies a fact against the authority's record. It does **not** establish that the host was honest, the model never got extra input, a player told the whole truth, or the inference provider deleted anything. A single trusted server could sign a sector assertion more cheaply. ZK earns its place if the player can choose a limited disclosure after the record is fixed, and other clients can verify it without asking the server to judge each claim. Otherwise prefer ordinary game permissions and lead with MPP. Use isolated per-player context, caches and memories. Keep hidden details local; a cloud model seeing the full world defeats the design.

## Proposed meter: price the intelligence, not the movement

Keep pathfinding, routine reactions and cached navigation local. Use one explicitly approved inference provider for occasional interpretation, planning or dialogue. A native integration supplies permitted semantic deltas; direct private sensor evidence goes to the local proof path, not the model. Track attribution by match, teammate, cause, request/attempt, model, tariff, uncached input, cache reads/writes, output and audio where supported. Avoid overlapping token categories. Separate provider cost, player price, outstanding reservations, cumulative authorization and settled amount. Missing final usage is pending, not zero. Reconcile retries by provider request ID. A cached provider response may have a cost; local compute isn't literally free.

[MPP Session guide](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) and [SDK](https://github.com/stellar/stellar-mpp-sdk) describe one funded channel, increasing off-chain authorizations and recipient settlement. Meter small units locally in fixed-point, carry fractions, and sign cumulative vouchers for bounded work chunks, not every frame or token. The documented voucher flow includes RPC simulation. Serialize across teammates; reserve maximum cost before dispatch, and refuse requests whose upper bound doesn't fit. A provider charging actual cost after usage must agree to extend bounded credit or reconcile prepaid chunks; MPP does not measure tokens or guarantee fair pricing. Stop blocks new authorizations, not work already signed or in flight. The [channel contract](https://github.com/stellar-experimental/one-way-channel) is unaudited, with a waiting period on unilateral close. Testnet only.

Do not let a spending chart become a hidden-role radar. During play show the payer an aggregate cap and delayed coarse usage; provide private itemized cost only once safe. Even aggregate timing can leak secrets. A host inspecting per-request traces or operating a shared inference endpoint remains a trust assumption. For competitive play, use fixed public windows or keep private decisions local. Never put player dialogue, role names or request logs into public payment references.

## Kill tests

1. Can a new player distinguish witnessed from relayed information, then change a rescue choice without revealing the route? Can a judge alter the sector and see rejection on testnet? If not, simplify the claim.
2. Stop during a billed exchange. Local play continues, no further voucher is signed, and the final close matches the last authorized amount. Show delivered usage separately. Verify with project-owned testnet identifiers.
3. If the game is more fun with unlimited free inference and only one hosted backend, explain why a channel beats ordinary billing. Strongest answer: bring an independent provider for a single session without buying a subscription. If that is not demonstrated, call it a payment prototype, not a provider economy.
