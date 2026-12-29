# Bagle

Bagle is a kit for creators to bring their games to players with human, bot and agent participation. Solo play with companions is one way to play when no other human is available.

## Language

**Creator**:
The person or team bringing a game to players. That role alone grants neither sponsorship nor signing authority.
_Avoid_: Crew creator, sponsor, signer

**Game author**:
The person who writes the game or its **game harness**.
_Avoid_: Operator, player

**Coding agent**:
A development tool that assists a **game author** without acquiring a **seat** or wallet rights.
_Avoid_: Player agent, signer

**Player agent**:
A controller that acts for a consented role within its **seat authority**.
_Avoid_: Coding agent, operator

**Operator**:
The party running bounded services under specific permissions. Operating a service does not by itself authorize spending.
_Avoid_: Sponsor, signer

**Showcase**:
An example consumer demonstrating a particular integration, not a claim of general game or engine support.
_Avoid_: Supported game, independent adoption

**Supported game**:
An independently existing game in which a person can play a real session with Bagle-controlled players through a **game harness**. A standalone Bagle demonstration does not count.
_Avoid_: Demo, simulation

**Game harness**:
The integration that connects one game to Bagle, translating what a **seat** can observe and which actions it can propose. The game remains the authority on legal actions and outcomes.
_Avoid_: Harness alone, game adapter, game driver, connector

**Agent runtime**:
The system that runs a **companion**’s decision loop. A different model alone does not imply a different **agent runtime**.
_Avoid_: Model, game harness

**Runtime adapter**:
The connection between Bagle and an external **agent runtime**. It translates requests and responses without granting additional **seat authority**.
_Avoid_: Game harness, agent runtime

**Catalog**:
The curated selection of **game harnesses** listed by Bagle. Independent authors can publish a **game harness** without a listing.
_Avoid_: Product catalog, marketplace, registry

**Product catalog**:
The products and terms offered within one game project.
_Avoid_: Game harness catalog, inventory

**Room**:
A session in which participants share game state under the game’s rules.
_Avoid_: Crew preset, match result

**Room invite**:
An invitation to seek admission to an existing **room**. It carries no **seat authority** or funds.
_Avoid_: Crew link, room pass, seat lease

**Room pass**:
A purchase of verdict certification, not admission to a **room**, a vote or hosted inference.
_Avoid_: Room invite, seat lease

**Proof profile**:
The versioned definition of a claim, its required inputs and the conditions for verifying it.
_Avoid_: Game rules, proof of origin

**Sealed verdict**:
A result bound to commitments and checkable under a **proof profile**. It does not establish where the inputs came from, fair play or payment.
_Avoid_: Trusted result, payment receipt

**Solo match**:
A complete private round of a **supported game** with exactly one human player and AI players filling all other required **seats**.
_Avoid_: Spectator simulation, single-player mode

**Seat**:
A player position in a match, occupied by a human or an AI player.
_Avoid_: Account, character

**Seat authority**:
The revocable permission to receive a **seat**’s observations and propose its actions under the current role, phase and communication rules. It belongs to one controller at a time and grants no spending rights.
_Avoid_: Companion identity, sponsorship

**Seat lease**:
A scoped, revocable grant of **seat authority** to one controller for one **seat**. It cannot authorize spending.
_Avoid_: Seat ownership, room invite

**Table talk**:
In-game dialogue visible to a **seat** in its current channel. A claim made in conversation is not proof of a role or an instruction to change permissions.
_Avoid_: System instructions, verified game state

**Crew**:
The lineup of **companions** a person chooses to play with or against.
_Avoid_: Team, allies

**Crew link**:
An invitation any player can share to start a fresh match with a **crew preset**. It grants neither access to an existing match nor permission to spend.
_Avoid_: Replay, live lobby invite

**Crew preset**:
An immutable, versioned description of a **crew**: public **personas**, requested skills, model preferences and compatible game setup. It carries no executable code, private memories, assigned roles, credentials or spending authority.
_Avoid_: Save game, personal companion backup

**Companion**:
An AI player with a recognizable **persona** that can occupy a **seat**. Its identity can persist even when its model changes.
_Avoid_: Model, teammate

**Persona**:
The public character traits of a **companion**, including how it speaks, whom it tends to trust and which risks it takes.
_Avoid_: Game role, model

**Social memory**:
An experience the player chooses to let a **companion** remember across matches. It excludes secret roles and privileged game information.
_Avoid_: Match state, transcript

**Crew creator**:
A person who publishes a **crew preset** for others to play. The **crew creator** need not pay for those sessions.
_Avoid_: Sponsor

**Sponsor**:
The person or organization that funds hosted AI usage for players in a **campaign**.
_Avoid_: Creator, player

**Campaign**:
A bounded allocation of sponsored inference for a particular game or **crew preset**. Two campaigns can feature the same **crew creator**’s preset without sharing their budgets.
_Avoid_: Crew link, wallet

**Campaign credit**:
The amount attributed to a **campaign** from one verified deposit. Equal deposits can create distinct credits; replaying the same deposit cannot.
_Avoid_: Deposit route, spending authorization

**Campaign treasury**:
The account designated to fund a **campaign**’s payment channel and receive its unused funds. A channel closing does not by itself prove a refund reached the treasury.
_Avoid_: Shared deposit destination, player wallet

**Sponsored attempt**:
One request for hosted inference against a **campaign**. A retry is a separate attempt, even for the same decision.
_Avoid_: Turn, game action

**Player tariff**:
The published rule for how much of the **campaign** a **sponsored attempt** consumes. It is distinct from the provider's bill.
_Avoid_: Provider cost, player invoice

**Spend reservation**:
The maximum **campaign** credit set aside for a **sponsored attempt** before it starts. A reservation is not a charge.
_Avoid_: Payment, channel authorization

**Channel authorization**:
The cumulative amount the recipient is entitled to claim against a funded channel. Successive totals replace rather than add to the previous total.
_Avoid_: Reservation, settled payment

**Channel settlement**:
The transfer of the amount owed to the channel recipient. It does not prove how the service was used or that any remaining funds were returned.
_Avoid_: Inference receipt, refund

**Runtime swap**:
A change of **agent runtime** controlling the same **seat** without changing the **game harness**. Changing only a model is not a swap.
_Avoid_: Model fallback, new match

**Confirmed action**:
An action the game acknowledges as accepted for a particular **seat**. Sending a proposal or paying for the decision is not confirmation.
_Avoid_: Intended action, paid request

**Companion preset**:
A shareable revision of a single **companion**’s public identity, **persona**, requested skills and runtime preferences. It can be added to a new **crew preset** without transferring private history or authority.
_Avoid_: Installed agent, saved player

**Crew lock**:
The exact versions and sources selected for a **crew preset** on a particular platform, including any explicitly accepted omissions. It identifies a setup, not permission to run it or a guarantee of identical play.
_Avoid_: Consent, match replay

**Local profile**:
A recipient’s own choices and revocable permissions for a setup. Changing it does not change the **crew creator**’s **crew preset**.
_Avoid_: Shared authorization
