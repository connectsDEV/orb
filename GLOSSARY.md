# Bagle

Bagle lets people play multiplayer games on their own schedule, even when no other human is available.

## Language

**Supported game**:
An independently existing game in which a person can play a real session with Bagle-controlled players through a **harness**. A standalone Bagle demonstration does not count.
_Avoid_: Demo, simulation

**Harness**:
A game-specific integration that lets Bagle-controlled players participate in a game. A harness may be independently published without being listed in the **catalog**.
_Avoid_: Game driver, connector

**Catalog**:
The curated selection of **harnesses** listed by Bagle. It is not the set of all independently published harnesses.
_Avoid_: Marketplace, registry

**Solo match**:
A complete private round of a **supported game** with exactly one human player and AI players filling all other required **seats**.
_Avoid_: Spectator simulation, single-player mode

**Seat**:
A player position in a match, occupied by a human or an AI player.
_Avoid_: Account, character

**Crew**:
The lineup of **companions** a person chooses to play with or against.
_Avoid_: Team, allies

**Crew link**:
An invitation any player can share to start a fresh match with a **crew preset**. It grants neither access to an existing match nor permission to spend.
_Avoid_: Replay, live lobby invite

**Crew preset**:
A shareable description of a **crew**, including public personalities and optional model preferences. It excludes private memories, credentials, executable code and spending authority.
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

**Creator**:
A person who publishes a **crew preset** for others to play. A creator need not pay for those sessions.
_Avoid_: Sponsor

**Sponsor**:
The person or organization that funds hosted AI usage for players in a **campaign**.
_Avoid_: Creator, player

**Campaign**:
A bounded allocation of sponsored inference for people playing a particular **crew preset**. Two campaigns can feature the same crew without sharing their budgets.
_Avoid_: Crew link, wallet
