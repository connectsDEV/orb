# Bagle Game Kit — private BUIDL draft

Copy only the section below after owner approval. This draft is not an entry or a publication authorization.

## Pasteable entry copy

### Bagle Game Kit — replace one bot without handing over the game

Bring your existing game and coding agent. Let a guest or agent take one decision. Your game enforces the rules; Stellar can independently verify the result and pay creators. Free play needs no wallet or paid model.

Inspect `detention.patch` against the 34-file baseline below. `git apply --reverse --check detention.patch` verifies the delta without editing files. Host a Free guest meeting, count Rue’s guest ballot, then return Rue to the bot in another round. Independently verify the creator split from a previous meeting and change the context to see it refused. Playing for free does not repeat the payment.

**Existing game, not a rewrite.** The pre-existing MozQuest game *Detention, Please! — After the Bell* is credited to brianzilla. Its pinned source baseline is `2be9dd3becc15a25397bc567fcdb9bb695228110`. In `examples/detention/school`, `guest.js` connects the guest view and lease, `bell.js` gates both the guest and the final vote, and `play.js` and `index.html` add optional room controls. **Enter school** still works offline. A room invite lets a guest request admission, a revocable lease grants one scoped decision, and a room pass buys certification, not a vote.

### Working product (30; tiebreaker)

- **Run it:** From the source root, follow README setup and run `node entry/start.mjs`. Rehearsed on Windows x64, Node 26.13.1, npm 12.2.3 and Chromium. The trusted loopback path needs locked npm dependencies and local package links, but no account, wallet, paid model or credentials. For all exercises, follow the offline native build instructions (Rust 1.97.1, `wasm32v1-none`, MSVC, cached crates and Stellar CLI 30.0.1); `BAGLE_CHANNEL_WASM` points to the separately built, pinned channel Wasm. `BAGLE_STELLAR_CLI` and `CARGO_TARGET_DIR` are optional path overrides. Launch with `node entry/start.mjs --proofs` or run `node entry/check.mjs` for six check groups. This is not internet hosting, general engine support or arbitrary player control.
- **Play it:** In Detention select **Free → Host guest meeting**, offer Rue’s seat, open the invite in a second tab, start the round, press **M**, ring the hall bell after cooldown and finish discussion. The guest has 20 seconds for one legal ballot; the host confirms the effect, then seat 4 votes last. No ballot or an explicit return allows the original policy to act; an uncertain effect is reconciled, not resent. In the separate Beacon renderer studio, ready two tabs, push versus hold, and remount from Phaser to React against Three.js: the confirmed move was cell **4 → 3**, with the same seat generation. Night Council is the included starter, not a second independently adopted engine.
- **What happened live:** In the captured first school meeting, a separate Chromium agent took Rue (seat 1). Both clients saw the ballot counted; the guest’s commitment matched the first of six committed on Stellar testnet before the host opened seat 4. The result was `0` (no unique non-Skip winner). The authorized run used the Kit loopback checkout API and isolated signing, not Varial or a manual wallet UI pass. Two earlier seals expired unexecuted; neither paid out. Both the author and the guest trials were automated, not human evaluations. The live run is complete; judges can play locally and verify the prior testnet receipt, not operate its wallets.

**Try the packages separately.** From the exported root, `node platform/install-web.mjs ../last-light` installs a two-player game in a new directory using only the local Room and Lobby packages. Run `npm start` there. In an automated two-tab check, Sun and Moon took the board from seven lights to four. Moon disconnected and resumed with four lights still on the board and Sun still next. Both tabs agreed on Moon’s win. This is a local multiplayer example, not a certified result or an independent adoption trial.

### Verify the restricted creator split without signing

The deployed Soroban contract verified the Groth16 proof and atomically paid **80,000 test stroops (0.008 test XLM) to the author** and **20,000 (0.002 test XLM) to the artist**. The seal transferred no principal. The four actual network fees totaled **17,259,835 test stroops** across upload, creation, seal and certification; no real money or paid inference was used.

In the source export, `evidence/creator-split.md` documents the recorded payment. The seven separate local exercises are indexed in `evidence/README.md`.

| Project-owned Stellar testnet evidence | Pin |
|---|---|
| Contract | `CDBO2NUZCAIRGJXGODF2GB7RNA2KXDWZVZUC3UHNKXZE7FAQB36RDFEO` |
| Wasm SHA-256 | `ef40b3c6d6dc5853ede522e8ab3d2e5f0ed3768d425e8ed56caba463bcabccaf` |
| Upload · ledger 6516771 | `211d989b18f005fd32f447d17c8447378b99001b434af7a17461cfc648346fac` |
| Create · 6516781/15 | `8ffa72da300bc64db96aa44e4848e8d8d0c11281f1d075c7c7385d998ed1c814` |
| Pre-lock · 6517216/30 · fee 79,072 | [`6cf8a82c9ea8e52746551470b232ccb22e85cbed89979a5a68ab06d49e575745`](https://stellar.expert/explorer/testnet/tx/6cf8a82c9ea8e52746551470b232ccb22e85cbed89979a5a68ab06d49e575745) |
| Certify · 6517224/17 · fee 23,629 | [`438258625c7d28188cf9aafd2297a6fbfd00cb198f919538a681f9e2c7aebf8f`](https://stellar.expert/explorer/testnet/tx/438258625c7d28188cf9aafd2297a6fbfd00cb198f919538a681f9e2c7aebf8f) |
| `evidence/release.json` SHA-256 | `7244e76e264c09c03862e9192e52b4e398c30f2b32f48c416f3b2688fc12269c` |
| `vk-contract.json` SHA-256 | `b5a63714ad17f1dd6371fcf975b6c141d10d1caada813e16c9851fe6146bea40` |

From the source root in PowerShell, compare the release digest above and run:

```powershell
Get-FileHash evidence/release.json -Algorithm SHA256
$env:BAGLE_RELEASE_CONFIG = (Resolve-Path evidence/release.json).Path
node kit/cli.mjs verify evidence/verdict.json --sha256 9669ab211918c3fce94ff954f9d2bb88624b2c575b892e35bf2c74524b65d508 --context badf15f9bb464fe17e1818a453bea5d73b7359c1650189b8c05d87ece5fd0194 --rpc https://soroban-testnet.stellar.org
```

Expected: `corroborated`, exit 0 if RPC history is retained. Without `--rpc`, proof valid only. Independent CLI and raw SDK replay confirmed the seal, payment legs and certification; wrong meeting, a rehashed changed result and reversed same-key history conflicted (exit 1); missing history was unavailable (exit 2). The proof checks the seven legal committed openings and exact result, not voter identity, how or when private choices were made, whole-match fairness, or whether the host saw or chose a vote. **The host knows the votes.** The circuit and single-developer demo setup are unaudited.

### Innovation (25)

[Spawn](https://www.spawn.co/) inspired getting from creating with friends and coding agents to playing together. Bagle starts from an existing game, not an in-product builder or distribution network. The design connects coding-agent review (Multiplayer Agent), lobby lifecycle (Playroom), replaceable seat control (PlayerThree), game-owned physics (Photon Fusion Web), local operations (Beamable) and a bounded proof (ZKGameKit). These are references, not measured parity, managed hosting or a proof of the entire game.

[SoroDOOM](https://stellar.org/frontier/projects/sorodoom/) stores a replay; [ZKP Pong](https://stellar.org/frontier/projects/zkp-pong/) proves match rules. Bagle keeps the game off-chain and proves one hidden tally before the contract pays creators. [Quarterly Ascension](https://stellar.org/frontier/projects/quarterly-ascension/) pays for agent actions over testnet MPP. Our separate local path routes sponsorship to a room, meters an agent decision and enforces Stop: late responses cannot act, and authorized amounts still reconcile. No live provider is claimed.

### Market fit (25)

A fresh coding agent built a rescue-lead election from the packaged Night Council starter. With the same final vote the bot tied, a guest elected Mara (3/7), and revocation restored the bot tie. Setup took **119 seconds** to scaffold, **five agent-edited files**, and **40m04s** end-to-end including a wait for a missing cached dependency. The CLI and MCP checked a bundled proof, not a rescue-game certificate. This measures an automated integration, not human usability or demand.

### Code quality (20)

Use the README’s Beacon protocol replay, release controller, trusted preview and negative receipt tests. Repeat the local exercise to compare deterministic Beacon artifact IDs. Tenant boundaries are checked in the controller, not through hostile-code execution.

Run `node entry/check.mjs` after native setup to inspect positive and refusal results. Two local builds were promoted and rolled back; a draining ticket stayed pinned to its original build. Out-of-role builds, promotion without checks and fenced ticket use were refused. These checks cover scoped project and room permissions, not hostile-tenant containment. Original included work is MIT; third-party terms still apply, including the fonts’ OFL and snarkjs’s GPL-3.0.

| Local Stellar exercise | Checkable result and boundary |
|---|---|
| W-address routes | Synthetic XDR credited 1,000/500 units to separate routes in one pool; wrong tag, cross-room use and replay refused. No deposits sent. |
| Hybrid ML-DSA-65 | Wasm applied cap 50 → 80 → 70; missing coapproval, retired key and Stop refused. No network signature or quantum-safety claim. |
| Shared fleet | Two enrolled issuers followed update and rollback; a pinned issuer stayed put and unauthorized activation failed. Local Wasm only. |
| Confidential wallet/auditor | Scoped auditor authenticated three encrypted amounts and replayed 10 events; tampering and auditor spending refused. Trusted simulator sees plaintext; not a ZK wallet or token contract. |
| Streaming MPP | Local SDK and Wasm confirmed one game effect; 41/59 simulated stroops paid/returned; stale and post-Stop results did not apply. No provider invoice or live voucher settlement. |
| Bounded treasury | Five jobs across simulated CCTP V2, LayerZero OFT V2 and Axelar ITS inputs; unknown delivery blocked another rail, and caps, grants and Stop were enforced. No live rail or real transfer. |
| Guarded compute and qualified-agent markets | Local Wasm rejected unsafe quotes and duplicate settlement; one of two qualified commitments completed. No live orders, independent supply or customer spend. |

## Owner only — do not paste (30 Dec 2026 UTC)
Editorial references: [Creator split case](../submission/evidence/creator-split.md) · [Spicy and Wild evidence](../submission/evidence/README.md).
Replace the two export paths in the Verify section with absolute public file links pinned to the approved public commit before pasting.


- **Registration and entrant fields pending:** verify eligibility, register on DoraHacks, confirm entrant/team details and personally accept the [official terms](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules), including public submission and publicity rights. Do not collect personal details here. Winner/payee identity and tax documentation are separate if requested.
- **Public repository URL pending (required):** approve the exact in-window full-source export, rights, license and notices, evidence digests, clean-host run path and scoped disclosure; publish a separate eligible open-source repository and enter its real URL. Do not expose the private monorepo, ballots, logs, keys, unsubmitted signing envelopes or invitations. The above deposit/market exercises are not platform qualification. A live demo URL is not supplied (README run path instead); video is optional and not supplied.
- **Final BUIDL review and submission pending:** owner approves the exact package, verifies judge access and posts the title, description, repository, run instructions and Stellar IDs. Recheck the [official countdown](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail) before acting. Original cutoff was 29 Dec 2026 20:00 UTC; organizer extension last recorded as **1 Jan 2027 17:00 UTC**. Preserve these separately; the live countdown governs. No registration, publication or submission is represented as done.
