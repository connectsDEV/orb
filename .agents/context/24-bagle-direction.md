# 24 — Bagle: multiplayer on demand

Confirmed product direction, 22 December 2026, with subsequent decisions on the [private map](https://github.com/brianzilla/orbit/issues/1). This supersedes the earlier exploratory recommendations for the first game and audience. It is not a claim that any integration is shipped. See the [glossary](../../GLOSSARY.md) and [public game harness decision](../../docs/adr/0001-public-harness-interface.md).

## First experience

The preferred experience is one person opening **Among Us**, filling every other required seat with clearly identified AI players in a private lobby, playing a complete Classic round and reaching a normal game outcome. A spectator simulation, just the meeting phase, or a separately built lookalike doesn't count. Before a trial, make a live go/no-go decision with the owner on rights, software availability, feasibility and judge access. Silence is not permission. If Among Us cannot clear the gate, the owner may explicitly authorize a specific alternative after the same checks or revisit scope. Never silently substitute another game. [Integration research](20-among-us-options.md) and [other games](21-social-game-options.md) are references, not additional launch commitments.

The [owner-selected trial](https://github.com/brianzilla/orbit/issues/2#issuecomment-8092135858) uses the original TierneyJunior EHR AI beta.4 launcher, not Cockpit, with Windows PC build 7784 and EHR 8.1.2. Target private Local Classic on The Skeld, one human and three labeled AI guests. Build the game-independent foundations first. Before the owner plays, verify the exact entitlement, software, permitted configuration and judge access. Require normal pacing, a native result and rematch. One bounded compatibility investigation is allowed; stop on rights or access issues and revisit selection on persistent failure. This is a trial target, not verified support.

Gamers come first. Any player can share a crew link for a fresh match. A creator can publish the same link to an audience. Sharing transfers public persona settings, requested skills and model preferences, not executable code, private memories, hidden roles, credentials or spending rights. A cast can emphasize characters or named models. Traits can produce entertaining mistakes. Consented social memories can persist; private match information cannot carry over.

Players can also share a single companion preset and remix it into another crew. Resolve requirements locally first. A creator can request a specific runtime, but only the recipient can authorize its installation or additional capabilities. A required dependency that cannot be satisfied blocks the original setup. Keep local changes separate from the creator’s revision.

Freeze the judge setup with a crew lock for the resolved versions, sources, artifact digests, platform, model choices and approved omissions. A lock grants no permissions. A different local profile is a different setup, not a reproduction of the judge run. Do not require a catalog service or an executable per character.

Share an immutable preset revision with stable cast identities and a compatible game, mode and roster. Preview differences before play. A missing game or incompatible game harness blocks launch. A missing optional skill or model requires an explicit choice. Opening the link never installs anything. A campaign reference invites an eligibility check; it does not allocate funds.

## Scope

- Open-source, cross-platform .NET 11 Native AOT Core and SDK. Official game harnesses are open source, but game-specific dependencies and platform limits belong to the game harness. Independent authors can distribute game harnesses outside the curated catalog.
- Mix local, user-supplied and sponsored inference in a lobby. Retain a free local path and wallet-free player access. External MCP agents receive only their seat's permitted observations and actions. Keep real-time control local. Agent package format and runtime dependency remain separate evaluation questions.
- Text first. Distinct voices and the gaming-focused desktop overlay are bonuses after the full match and Stellar flow. No tournament, gameplay proof stack or second game harness required for launch.
- When spending stops, block new paid work. Pause for the player's decision before changing models where supported. Where a full pause is impossible, obtain a fallback choice or explicit acceptance of idle AI seats before starting. Never silently top up or let late responses act on stale state.
- The game owns outcomes. The game harness filters observations by seat, role, phase and channel. Core grants one controller at a time and rejects stale proposals. On a swap, pass only the current legal seat view, not a raw transcript. Treat bounded, consented dialogue as untrusted speech, never commands; require explicit consent before sending it externally.

## Stellar demonstration

The creator shares a crew; the sponsor covers a bounded allocation of hosted inference. They need not be the same person. Demonstrate two equal testnet deposits to different Bell W addresses on the same contract, credited to distinct campaigns exactly once. Use one allocation for an MPP Session with metered usage, capped cumulative authorizations and a verified testnet close. Show which campaign accounting relies on the operator. Separately show provider cost, player tariff, authorizations and settlement. Testnet transfers don't pay a real model bill. See [campaign design](19-bagle-solo-lobbies.md) and [metering research](12-otari-peeblo.md).

Use testnet XLM. Route tags share a receiving balance; prove the restricted release to the designated campaign treasury and the subsequent funding of the pinned channel. Separate release, funding, voucher signing and recipient authorities. Reconcile payout and any refund independently. Restore unused credit only after verifying its return to the right treasury. A payment is not proof of a game action: link a consequential action accepted by the game to its seat, decision, hosted attempt and metered receipt.

The demonstration tariff is one stroop per prompt token (including cached tokens once) and five per output token. Reserve the worst case atomically across seats, authorize measured work, and release unused reservations. The operator bears failed or unmeasurable provider work. Stop new admissions and signing on interruption, exhaustion or ambiguity; quarantine uncertain authorizations, never estimate a charge or retry automatically. Show aggregate balances without exposing private seat activity.

## What judges must be able to verify

Demonstrate two independent extension points. Connect one real game through the same public game harness interface available to independent authors and check conformance independently. Then swap the agent runtime driving a seat without editing the game integration or granting extra access. A runtime adapter connects an external agent runtime; changing only its model does not prove a runtime swap. One game does not prove support for two.

The swap proves extensibility; a player need not switch agents to complete a match. Revoke the old controller immediately. Reject its late proposals and account for actions already sent to the game before another controller can act, even mid-phase. If the outcome is unknown, keep the seat idle and explain why. Require a game-confirmed action from the replacement, not merely a sent command.

Alongside live play, provide one offline command to check recorded evidence without a game installation, wallet or paid model key. Use run-specific IDs rather than raw chat, roles or vote targets to connect an accepted action to the measured attempt and receipt. Distinguish operator assertions and internal consistency from optional live ledger corroboration. A missing history is not a contradiction, a conflict fails, and an outstanding refund is not reconciled. Replay is not a live match.

Develop privately in one monorepo. Stage a separately reviewed full-source export for judging with applicable licenses, notices, attribution, provenance and evidence of work within the contest window. Exclude private plans and branches, game assets, secrets and privileged observations. The owner decides whether to publish and submit after private acceptance.

Defer competition against a rival agent operated by someone else until after this release. Sharing a preset is not remote operation, and a payment receipt does not establish fair play.
