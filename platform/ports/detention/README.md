# Detention, Please! · After the Bell — Orbit source port

[Issue 94](https://github.com/brianzilla/orbit/issues/94) · [Source-only decision, 1 Jan 2027 NZDT](https://github.com/brianzilla/orbit/issues/50#issuecomment-8258788904) · [Scoped pickup](https://github.com/brianzilla/orbit/issues/94#issuecomment-8258822860).

## Pin and rights

Only `examples/detention` at Orbit revision `5776d0fcffe89b38d93558bae630969bdf49e2fc`. The tracked tree was queried with `git ls-tree -r`; listed source and notices were inspected as Git text with `git show`, with no asset decoding, vendor traffic or upstream Detention access. The historical [Orbit import](https://github.com/brianzilla/orbit/issues/67#issuecomment-8166621536) identifies original Detention revision `2be9dd3becc15a25397bc567fcdb9bb695228110` for provenance only. Neither snapshot nor upstream is modified in place.

Original game, procedural art and sound by **brianzilla for MozQuest**, © 2026 brianzilla, MIT per the snapshot's `LICENSE` and `NOTICE`; preserve both unmodified. The native engine is plain browser JavaScript (Canvas/DOM/Web APIs), with no third-party engine or new dependencies. `pack-school.ts` uses Node built-ins for optional inlining, not a build prerequisite for the authority. Its packed output embeds fonts and the two notices; it is excluded from this port's use. Original native guest/certification uses an optional separate Bagle host; it is not a dependency of seven-pupil play.

| Tracked fonts (Git metadata only; excluded from source overlay) | Retain original notice in any separately approved distribution |
|---|---|
| `school/fonts/atkinson-400.woff2`, `atkinson-700.woff2` | `school/licenses/atkinson-OFL.txt`, SIL OFL 1.1, © 2020 Braille Institute of America, Inc. |
| `school/fonts/bricolage-800.woff2` | `school/licenses/bricolage-OFL.txt`, SIL OFL 1.1, © 2022 The Bricolage Grotesque Project Authors |

The OFL fonts remain under their own license, not MIT. Do not sell fonts standalone, relicense them, omit their notices, or use reserved names on modified versions without permission. No fonts, art/audio files, recordings, binaries, game source copies, private match data or generated packs go into the SDK. [The owner’s named consent](https://github.com/brianzilla/orbit/issues/83) and this source grant do not authorize importing a game, launching it, installing anything, hosting, footage, redistribution, certification, signing or payment. Preserve all notices in the reviewed build inputs. No upstream, contest or independent-kit reuse credit ([#54](https://github.com/brianzilla/orbit/issues/54), [#55](https://github.com/brianzilla/orbit/issues/55)).

## Reproduce the source change

Read all and only paths in `overlay.json` at the pin into a `Map<string, Buffer>`, using raw Git blob bytes (no checkout newline conversion). The supplied blob identities and zero-based UTF-8 byte edits are the exact authored diff. Use the shared verifier from this directory:

```js
import { prepareOverlay } from '../overlay.mjs';
const changes = prepareOverlay('detention', blobs);
```

This returns only changed `examples/detention/school/bell.js` and `examples/detention/school/workshop.js` plus root `bagle-adapter.mjs` and `bagle-lease.mjs`. It writes nothing. A later authorized isolated build host overlays these paths onto the pinned source, mounting only whitelisted inputs. Do not serve the repository root, put the authoritative engine or modules on the remote player origin, or use the inliner for this host. Under the game tree, keep `school/` for the school inputs; the two generated modules are siblings at the materializer root. The normal `school/index.html` still uses its original classic scripts and stylesheet mapping; the old guest stays separate at the original loopback `/detention/` path with its original Bagle routes, if separately authorized.

## Trusted room binding

The original school runs in one browser realm, with the raccoon and six autonomous pupils. There is an optional first-meeting guest ballot for Rue, not a second roaming pupil. The overlay gives the creator a separate authority entry to that same engine. In a later approved isolated browser authority realm, load these native classic scripts from `examples/detention/school/` in order: `plan.js`, `walk.js`, `chores.js`, `workshop.js`, `art.js`, `lab.js`, `greenhouse.js`, `library.js`, `music.js`, then the overlaid `bell.js`. These registrations and the original Campus/Walk collision graph are required. Do not load `play.js`, the guest UI or media rendering scripts in that realm. From a trusted ESM host module next to the generated modules:

```js
import { openDetention } from './bagle-adapter.mjs';
const room = openDetention({
  openRound: globalThis.Bell.open,
  clock: () => Math.floor(performance.now()),
  seed: 42, seconds: 0, side: 'surprise',
});
```

Seat IDs: **1 Rue**, **2 Bo**, **3 Kit**, **4 Raccoon**, **5 Jo**, **6 Dev**, **7 Paz**. A room starts at round `1`. A trusted host attaches a member to one precise seat by `bind(round, pupil, { memberId, generation, epoch, expiresAtMs })`. Absent leases use native bots. Takeover clears bot routing and intent, and revocation clears pending commands and native motion without reopening the school, changing roles, or resetting a pupil's chore; the normal bot code takes over the same actor and project state. Reconnect on a still-live binding uses the same member and newer carrier epoch without extending that binding; after revoke/expiry it needs an explicitly granted newer generation. `revoke(round, pupil, { memberId, generation, epoch })` fences the old generation. `rematch(round, { seed, seconds, side })` is host-only at the native end, returns the new round number, and requires new grants above the previous seat generations. Use a room-specific authenticated routing context as well as the round number; round numbers are not globally unique.

Route only authenticated, seat-scoped inputs through `submit(round, pupil, { memberId, generation, epoch, sequence }, action)`. Stamp trusted member, generation and epoch from the active binding, not from message claims. No remote operation binds a seat. `true` means queued, not applied. Drive one authority `step(dt)` in fixed substeps up to 50 ms; route returned `refusal` text (empty on native acceptance) only to the exact authority in the receipt. Per substep, game effects are ordered by seat ID and not replayed. Do not fan out `step()` results or expose methods of the authority object to players. The adapter has no socket, service, wallet or room creation side effect.

- Movement is `move {x,y}` in `[-1,1]` for one host substep or `go {x,y,floor}` in native pixels. The native collision solver and waypoints decide the motion. Zero stick input does not cancel a floor route; a nonzero stick input does.
- Submit the typed station, emergency or plane action exposed by the observing pupil's view, omitting its display `label`. Native reach, role, station, stage, visit, cooldown and incident checks remain authoritative (`work`, `counter`, `restore`, `ring`, `report`, `plane`, `clear`, `sabotage`). For chores, use `press {job,control}`, `cancel {job}` or `commit {job,choice}` with the current scoped job token. A different pupil's board or a superseded stage cannot be substituted.
- During a hearing, use `speak {hearing,kind,target}` (`accuse`, `defend`, `ask`, or `pass` with target 0) and `question {hearing,claim}` with an index advertised in `meeting.claims`. Hallway sightings may be shared as alibis but are not station claims and do not get a question button. One main contribution per pupil and one question for the class; automatic testimony and replies never speak on behalf of a pupil who has been human-controlled in this round. Shared text names seat 4 as Raccoon, not “You.” `point {hearing,target}` uses target 0 for Skip. Seat 4 (or its fallback) advances `tally` and `return`; a leased seat 4 uses `continue {hearing,phase}`.
- Publish each `observe(round,pupil,{memberId,generation,epoch})` response only to that current binding. It carries that pupil’s own side, visibility, route, notebook, available controls and job; public emergencies and discussion are shared. Individual ballots, the referee log, and counterfactuals are never projected to clients; clients get voting participation, aggregate counts and a verdict. No anonymous or spectator private-view path.

**Six before four:** the network authority uses native hearings and native verdicts. Six ballots lock in seat order `1,2,3,5,6,7`; only the trusted room can read the frozen batch via `lockedPoints(round, hearing)`. Before an authorized certificate run, the operator must record the exact six commitments and reconcile the approved sealing/confirmation operation for that same round and hearing before passing the exact returned batch into `openFinalVote(batch)`; an early or substituted acknowledgment cannot open it. For authorized ordinary play the host can acknowledge the in-memory lock without requesting a certificate. Seat 4 stays blocked until the matching acknowledgment is used. No proof, anchoring, payment, witness handling or cert run is implemented by this adapter. Native local and Rue-only guest ballot/sealing branches are separate and unchanged.

## Evidence and later checks

Source preparation only: no native runtime, packaging, services or players executed here. `node --test platform/ports/detention/adapter.test.mjs` is the first-party seam check for the reviewer: all seven scopes and exact typed handoff, cross-seat read/write denial, old carrier and replay, queued expiry and revoke, action denial, ordered host acknowledgment and rematch isolation. The game-specific work remains the collision/visibility model, native projects/emergencies, hearing UX, renderer and transport integration. The reusable part is the seat lease and the trusted room-to-game binding, not standalone view logic or certificates.

After an exact separate owner grant, first compare the normal outcome and rejected stale action against the original pin in the authorized host. Preserve offline keyboard/touch and the original Rue guest/revocation path. Then exercise two consented people plus five fallbacks and seven simultaneous human clients in one school; test joining and disconnecting during an open chore, role and same-pupil return, a real emergency, discussion, private view isolation, the six locks before seat 4, a normal tally, and a fresh rematch. Ring as seat 4 and compare labels from another seat. Question an uncorroborated claim with seven human controllers and check that no other human is made to speak. Share a hallway alibi and reject its index as a station question without interrupting the hearing. Keep rejected and accepted effects and redacted evidence separate from role notebooks and ballots. For any certification or external operation, apply every pre-run package, limits, unique reservation and no-unknown-retry requirement of #94; no acceptance follows from this source exercise.
