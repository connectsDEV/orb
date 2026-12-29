# 15 — Full Orbit feature map: what belongs in Bagle?

> Historical research only. The 21 December prioritization, including “Skip” and “Overkill”, is superseded by [Verify all Full Orbit protocol prompts against official implementations](https://github.com/brianzilla/orbit/issues/113) and [Bagle Game Kit — Build, deploy, operate and monetize multiplayer games with your coding agent](https://github.com/brianzilla/orbit/issues/50). Use the live tracker, not these notes, for current scope.

21 December 2026. Proposal, not implementation. [Earlier briefs](14-earlier-stellar-briefs.md) · [Otari accounting](12-otari-peeblo.md) · [Gaming precedents](13-bagle-stellar-games.md). The [Full Orbit brief](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) is a retrospective. A network release, an ecosystem product, a hackathon suggestion and a judging criterion are four different things. The [rules](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules) award working product 30 (also tiebreak), innovation 25, market fit 25 and code quality 20. No multiplier for difficulty or number of tracks.

## Six mainnet upgrades

Dates and features: [official version history](https://developers.stellar.org/docs/networks/software-versions), [organizer resource sheet](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources). The sheet skips the details of P29. The history confirms no new CAPs there. Selected features, not full changelogs.

| Mainnet 2026 | Platform change | Bagle application or limit |
|---|---|---|
| Jan 22 · P25 X-Ray | BN254, Poseidon/Poseidon2 primitives | Verify one hidden observation claim, not the model's entire decision process. |
| May 6 · P26 Yardstick | More BN254 operations, account/trustline creation through the Stellar Asset Contract, finer storage lifetime controls | Support proof verification and onboarding. Storage lifetime is not a precise authorization expiry. |
| Jul 8 · P27 Zipper | Authentication delegation and address-bound Soroban credentials | [Delegate checks](https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth) to a policy enforcing permitted funding; caps aren't automatic. |
| Sep 16 · P28 Adapter | Externally managed contract executables, sparse maps, faster ledgers highlighted by organizers | A studio could maintain many lobby contracts together. Pin the actual rules used by each active match. |
| Oct 1 · P29 | Security-focused release | Upgrade baseline, not a gameplay feature. |
| Nov 23 · P30 Bell | Muxed contract addresses, ML-DSA verification in contracts, millisecond ledger-close timestamps | Route supported deposits to one contract using opaque IDs. [Bell guide](https://stellar.org/blog/developers/bell-protocol-30-upgrade-guide): Soroban ledger timestamps still use seconds. Do not clock gameplay or individual token charges on-chain. |

## Ten Mixtape themes, grouped by need

[Organizer overview](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) and [technical references](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources). Left two columns report their themes and examples; the final column is our assessment.

| Theme | Examples | Application |
|---|---|---|
| Protocol upgrades | P25–30, above | Authority, proofs or deposit routing where needed. |
| Real assets | SAFO, SWEEP, JQQQ; over $5B in funds and treasuries per the brief | No need for a player. Don't invest session funds. |
| New dollars | USDT0, USDe, MGUSD, YLDS joining USDC, EURC, PYUSD | Use one supported test asset for predictable pricing. Using USDC isn't adopting a newly issued asset. |
| Connected chains | CCTP, LayerZero, Axelar | Later: optional USDC funding from another chain. CCTP supports testnet; organizer lists USDT0 as mainnet-only. |
| Agents with wallets | x402, MPP, CLI for agents | Buy a temporary seat from a provider. A session fits repeated inference; no per-frame payments. |
| Privacy | Confidential Tokens, Private Payments preview, Noir and RISC Zero verifiers | Token confidentiality is not secret game state. Organizers recommend Groth16 for hidden inputs over their listed Noir verifier. |
| Better data | Reflector, RedStone, Pyth, Chainlink | A fixed provider tariff in the settlement asset needs no oracle. Price feeds don't independently measure token usage. |
| DeFi | Curve, Sushi, AXIS, Zenex, Templar, Blend v2.1 | Trading or lending is a separate product. |
| Smoother building | Smart Account Kit, OpenZeppelin v0.8, Registry, Scaffold Stellar, Stellar Skills, Raven MCP | Publish checkable rules and a game integration example. Developer tools aren't automatically player features. |
| Wider reach | Freighter became Varial; MetaMask added Stellar by default | Offer a familiar wallet or passkey onboarding. Check actual signing support for the chosen flow. |

## All 17 prompts

[Official Ideas](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas). Scope is the organizer's label, not a score. The last column is a proposed adaptation, not a claim of completion.

| Difficulty | Prompt | Fit for Bagle |
|---|---|---|
| Mild | Median price guard, reject stale/divergent data | Skip for fixed USDC tariffs. |
| Mild | CCTP USDC deposit from another chain | Later, if operators already hold USDC elsewhere. |
| Mild | Passkeys and sponsored transactions in an existing app | Let a host start a session without acquiring XLM. Sponsoring network fees doesn't pay for inference. |
| Mild | x402 in EURC or USDT0 | Alternative for one-off work, not an additional bill for the same MPP session. |
| Mild | Registry, reproducible build and verified source | Identify the deployed verifier and link build evidence. A name is not build verification. |
| Medium | Agent wallet with a daily cap and approved merchants | Restrict channel funding. A local one-match cap is not equivalent to smart-account enforcement. |
| Medium | CLI checkout plugin for x402 and MPP | Later developer purchase harness, not the game's UI. |
| Medium | Borrow against or exit tokenized assets | Skip. |
| Medium | Index agent payments and build a dashboard | Private post-match receipts are an adaptation. Chain data alone cannot yield individual off-chain calls. |
| Medium | Risk-labeled yield router | Skip. |
| Spicy | ML-DSA smart account | Separate wallet research, not proof of model behavior. |
| Spicy | Confidential token wallet with auditor view key | Financial privacy, not fog of war. |
| Spicy | Fleet upgrades via shared executables | Relevant only when many deployed instances need updates. |
| Spicy | Multiplexed deposits to a single contract | A studio could issue a W address per lobby. Inspect event data; no second deposit layer for one channel. |
| Wild | New market with oracle safeguards | Skip. |
| Wild | Per-second or per-token AI over MPP channels | Best fit: meter hosted reasoning, batch authorizations, let local gameplay continue on Stop. |
| Wild | Cross-chain treasury agent with human policy | Overkill for a bounded seat. |

## One player story: hold my spot

An explicit, consensual handoff in an original co-op game. The departing player hands one seat to a named AI until they return. A host approves a fixed testnet budget and provider. The bot receives only permitted observations, acts locally and buys occasional reasoning. It can use a restricted radio channel. On return, the game switches authority immediately and rejects stale bot actions; the payment client blocks new purchases, independently of provider settlement. Give the human a short handover and a private receipt. Test this with an interrupted action, simultaneous requests for the last credit, and a delayed model response arriving after handback. A bot replacement is not the innovation by itself; compare against an ordinary free bot on a task that requires communication.

| Bagle paradigm | What runs in the game/runtime | Where Stellar earns a role |
|---|---|---|
| Computer use | Optional local companion for games without an adapter | None. Do not imply screen access grants a player slot. |
| Embodied intelligence | Deterministic movement, local tactics, semantic observation deltas | Only optional remote decisions enter the meter. |
| Multiple agents | Per-seat authority and isolated observation histories | Share one payer budget for the same provider, not one unrestricted wallet per bot. |
| Voice | Interruptible conversation and local Stop | Meter supported audio separately; no raw conversation in payment records. |
| Persistent companions | Carry personality and consented memories between games; clear secret match context | No public memory store. Optional proof of an earned fact. |
| Game SDK | Host supplies scoped observations and executes permitted actions | SDK can expose a verifier and a provider receipt format. |

### Which thing to prove?

A scout can substantiate *I personally detected the beacon before handback* without publishing its route. The match must already have committed to a trustworthy observation record. The proof is useful only if another player can check it without being shown the route and the answer changes the rescue decision. It does not prove absence of other inputs or provider honesty. Hide sensitive cost details until disclosure is safe. A simple trusted-host assertion may be better for a single-server game.

### Which thing to bill?

[MPP Sessions](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) use a funded channel and separate commitment key. The smart account can constrain funding only if integrated; it doesn't automatically inspect off-chain vouchers. Meter provider usage precisely, enforce maximum pending spend before dispatch, and advance a serialized cumulative authorization in bounded increments. Keep quoted maximum, actual provider usage, player price, authorized value and settled value distinct. Reconcile prepaid unused work under explicit provider terms. Stop cannot recall signed commitments. [Unaudited channel contract and close rules](https://github.com/stellar-experimental/one-way-channel): use testnet. [Passkeys and relayer prerequisites](https://developers.stellar.org/docs/build/apps/guestbook/passkeys-prerequisites) are separate from MPP. [Deployment verification](https://developers.stellar.org/docs/build/guides/conventions/verify-deployed-contract) is separate from Registry naming and from code safety. [SAC transfer semantics](https://developers.stellar.org/docs/tokens/stellar-asset-contract#sending-to-a-muxed-address) put the W routing ID in event data, not a new wallet balance. Don't assume MPP accepts a W address in place of its channel.
