# 01 — Full Orbit: the actual brief

Research snapshot: 20 December 2026. Sources in order of authority: SDF/Stellar Hacks [official rules](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules) (updated Dec 9), [details and countdown](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail), [ideas](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas), [resources](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources). These are separate tabs; use a browser if plain HTTP returns 405. [Rise In](https://www.risein.com/programs/stellar-hacks-full-orbit) corroborates the calendar dates and prize pool, not the exact closing time. The Rules govern over any summary here.

## What is actually required

- Virtual, SDF-sponsored, run by Stellar Hacks on DoraHacks. The year-end theme is deliberately open. No mandatory track, Rust, custom Soroban contract, AI, mainnet, or minimum number of the year's launches. **There must be something running on Stellar.** Developer tooling is explicitly welcome. [Details](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail)
- Submission window **14 Dec 2026 16:00 UTC → 29 Dec 2026 20:00 UTC**, converted from the displayed UTC+13 timeline (15 Dec 05:00 → 30 Dec 09:00). This explains the apparent day difference with the December 14–29 prose. **DoraHacks countdown controls**, no late submissions. Register and submit a BUIDL before then. Only work during that window scores; the repo as of the deadline is judged. Rules can change; recheck the countdown before submitting. No fixed results date in the reviewed terms. [Rules §§2, 4, 12](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules)
- **Public open-source** GitHub, GitLab or Bitbucket repo, full source, clear README describing user, purpose, setup and limitations. Provide a “How to run” section in README or AGENTS.md with environment variables (no secrets) and **one startup command**, or a live link. Judges will clone/build/run. Include **contract IDs or a few transaction hashes** for testnet or mainnet verification. Disclose any mocks or unfinished functionality. Video optional. [Submission requirements](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail#submission-requirements)
- Use only original or properly licensed material. No secrets, private keys, harmful submissions, plagiarism, misrepresentation, evaluation manipulation, fake/borrowed on-chain evidence, or multiple accounts to game judging. Keep ownership, choose the license, grant SDF/organizer non-exclusive worldwide royalty-free publicity rights. Public, not confidential. [Rules §§4–5, 9–10](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules)

### Scorecard → what to put in front of a judge

The weights and tiebreak are [official](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail#judging); the evidence column is our recommendation. Unconfirmable claims score as not done.

| Criterion | Points | Proposed evidence for Mintern |
|---|---:|---|
| Working product **(tiebreak)** | 30 | Clean clone to one real intervention on testnet. Supply our own hashes, ledger numbers, expected operation and an independent lookup. Make the wrong and right cases runnable without a paid model, wallet, or microphone. |
| Innovation | 25 | Show how an existing explorer or general desktop agent gets the support question only half answered. Demonstrate exactly what route data changes the answer and how a spoken correction changes the selected evidence. |
| Market fit | 25 | A named operator and incident. Compare an actual manual investigation with the assisted one: time, incorrect credits, resends suggested, context switches. Clearly separate customer interviews from hypotheses. |
| Code quality | 20 | Small reusable verifier, permission boundaries, clear data handling, failures demonstrated with fixtures, typed sources and exact units, clear attribution and reproducible launch. |

**Prize/entry practicalities.** Solo or team. Each entrant must be at least 18 and of local majority age, eligible both at entry and payment. Check §3 for citizenship/location/residence restrictions, restricted-party lists, local cryptocurrency law, employer agreements and SDF/team/judge/household exclusions. $10,000 total USD value, paid in XLM at payment-day market rate. Per project: 1st $3,000; 2nd $2,000; 3rd $1,250; 4th $1,000; 5th $750; 6th–10th $400 each. One prize per project, one named payee responsible for splitting it. Payee must complete Didit ID/selfie and screening, confirm team eligibility and supply address and requested tax forms **within 14 days of notice**; other members can also be checked. Normally paid within 30 days after announcement and verification; prizes may go unawarded. Provide the right memo for an exchange address. No purchase necessary. [Rules §§3–8](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules)

## What Stellar actually said was overdone

The [Ideas tab, “Already built (a lot)”](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas#already-built-a-lot-) explicitly says these can still win. This is an **originality baseline, not a ban**. Left column reproduces the complete set; right column is analysis, not a judge's instruction.

| Repeated submissions | Practical consequence |
|---|---|
| Shielded pools and mixers | Keep sensitive screen content off-chain; don't add a privacy pool as a storyline. |
| x402 paywalls | Selling one endpoint isn't the product. If paying for assistance, show precisely what stops being bought on interruption. |
| Agent registries and marketplaces | Start with one concrete tool and one recipient of its output. No catalog or token needed. |
| ZK KYC gates | No identity ceremony to try a screen assistant. A routing ID is not a proof of identity. |
| Proof-of-reserves demos | Proving where a specific payment went is distinct from certifying a balance sheet. |
| Battleship or poker clones | Borrow the fast reveal, not the game. Give the judge a real ambiguous case to resolve. |

### The positive prompts are revealing, too

All from the [organizer's Ideas tab](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/ideas), abbreviated. None required.

| Their scope label | Suggested directions |
|---|---|
| Mild | Median/staleness oracle guard, CCTP deposit, passkeys plus sponsorship in an existing app, x402 in EURC or USDT0, reproducible Stellar Registry publication. |
| Medium | Agent wallet with daily and merchant limits, CLI for x402 + MPP, tokenized-asset lending/exit, agent payment index, risk-labeled yield router. |
| Spicy | Quantum-safe account, confidential wallet with view key, fleet upgrades via shared executables, one contract with many muxed deposit addresses. |
| Wild | A missing market with oracle safeguards, metered AI inference over MPP channels, cross-chain treasury agent under human policy. |

Notice the distinction: they discourage another generic x402 paywall while explicitly inviting payment experiments. The novelty has to be in what the user gets, not the HTTP status. Their stated preference is for a working focused project over an unfinished moonshot.

## Useful pieces of the 2026 toolkit

The [resource sheet](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/resources) says build against **Protocol 30 / Bell** and lists Stellar CLI 30.0.1, Soroban Rust SDK 30.0.0 and JS SDK 17.4.0 (Node 22.12+). These are organizer baselines, not required dependencies. Use the [network software table](https://developers.stellar.org/docs/networks/software-versions) when pinning. Don't use a protocol headline to claim a feature has SDK, audit or testnet support.

| Opportunity | Product implication and source |
|---|---|
| Muxed contracts (Bell) | A new destination can be one contract plus a 64-bit route. Distinct from older classic muxed accounts. The [SAC event](https://developers.stellar.org/docs/tokens/stellar-asset-contract#sending-to-a-muxed-address) is the important part for deposit support, not just generating a W address. |
| Delegation and smart accounts | [Protocol 27 delegate auth](https://developers.stellar.org/docs/build/smart-contracts/example-contracts/delegate-auth) and [Smart Account Kit](https://github.com/stellar/smart-account-kit) are options for narrow authority. Resources explicitly caution about unaudited client kits. Testnet only for our experiments. |
| Agent payments | [MPP sessions](https://developers.stellar.org/docs/build/agentic-payments/mpp/channel-guide) enable many signed off-chain commitments; [x402](https://developers.stellar.org/docs/build/agentic-payments/x402) and the [agent CLI](https://developers.stellar.org/docs/tools/cli/agent-cli) make basic API checkout less distinctive. |
| Existing tools to complement | [Stellar Lab](https://lab.stellar.org/) inspects transactions; [Raven MCP](https://raven.stellar.org/) serves docs and ecosystem data; [Stellar Skills](https://skills.stellar.org/) provides guides. Explaining docs or decoding XDR alone is a weak reason to install a desktop agent. |
| Tempting scope traps | Resources mark USDT0 mainnet-only, Circle CCTP testnet-capable and many privacy tools preview-stage. The linked [hackathon FAQ](https://github.com/briwylde08/stellar-hackathon-faq) warns that same-code test assets may have different issuers across integrations. Avoid relying on public liquidity for a repeatable demo. |

## Before committing to a design

[Builds](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/build) showed **“Private Builds list”** despite a public counter of 513 builds and 1,385 hackers at observation. No public census, final count or acceptance rate can be inferred. Individual public pages and GitHub repos still give meaningful counterexamples; see [competitive landscape](07-field-notes.md). No Full Orbit winners yet at this snapshot.

If relying solely on reads of existing payments, ask the organizer whether that qualifies as running on Stellar. Better: include a **real, project-owned testnet case generator** and a read-only investigation client. Never borrow a competitor's hashes. For ambiguity use the [event contact](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail#hackathon-support) or [Stellar Dev Discord](https://discord.gg/stellardev); the official team says it never DMs first asking for keys, seed phrases or payment.
