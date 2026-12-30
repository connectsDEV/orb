---
name: bagle-game-kit
description: Inspect or preview an existing game, plan Room v2 multiplayer, compare unsigned Bagle releases, integrate a v1 guest ballot, verify a private tally or prepare a verdict certificate.
---

# Inspect a trusted project

1. **Propose the descriptor.** Run `npx --no-install bagle-kit import <game-directory>` on the developer's trusted local build directory. Show the developer the proposed `bagle.json` and file hashes. Without a descriptor the two conventional files give this proposal:

   ```json
   {
     "protocol": "bagle/room/v2",
     "scope": null,
     "entry": "server.mjs",
     "preview": "index.html",
     "files": [
       {"path": "index.html", "visibility": "public"},
       {"path": "server.mjs", "visibility": "server"}
     ],
     "base": null
   }
   ```

2. **Wait for the developer to apply it.** Ask them to set `scope` to their `tenantId` and `gameId`, correct the entry paths, include every required prebuilt asset with its visibility, and explicitly save the reviewed descriptor. If the conventional files are absent, use the actual paths rather than creating stubs. Keep secrets outside the list. Inspection neither ports the game nor proves its imports are complete.
3. **Check the applied descriptor.** Repeat `import`. For a file-list error, compare the actual build with the listed paths: one server JS entry, public preview HTML and each required asset listed once. Show a correction and wait for the developer to apply it. For an unsupported protocol, stop until there is a compatible `bagle/room/v2` integration; changing a version string is not a port.
4. **Hand preview to the developer.** Have them run `npx --no-install bagle-kit preview <game-directory>` on the trusted build. They review scope, visibility and hashes, then personally enter the displayed approval line or cancel. Never supply approval for them. Ask them to open the printed URL locally and press Enter in the terminal to stop. This serves their captured public files, not the starter or server entry. For missing assets, check exact listed URLs without query strings. Use same-origin script and style files; inline code, workers and API calls are blocked. A static page is not a multiplayer test.
5. **Compare builds.** Run `npx --no-install bagle-kit release-plan <game-directory> --target self` (or `cloudflare` or `managed`). For the next comparison the developer can put the previous reviewed `snapshot` for that same target and project in `base`. Show added, changed and removed files, review ID and rollback reference. The plan is unsigned: a previous artifact ID is not evidence of deployment or rollback. Author access grants neither a player seat nor authority to run a service, spend, sign or publish.
6. **For read-only MCP**, launch `bagle-kit mcp --project <game-directory>` after review. Call `kit_project({})`, `kit_preview_status({})` and `kit_release_plan({"target":"self"})`. Restart after applying or changing the descriptor. Tools rehash listed files and take no paths. Report `running` only as a matching preview, not a successful render. For `stale` ask the developer to stop and review the changed build; `unconfigured`, `stopped` and `unavailable` do not establish an active preview.

# Integrate existing gameplay (Room v2)

1. **Check the packages.** Read “Keep the game's authority with Room v2” in the installed `@bagle/game-kit` README. Verify the developer has the separate private `@bagle/room` and `@bagle/lobby` versions it names. If missing or mismatched, report the required pair and stop before running the host. A descriptor, static preview or v1 ballot check cannot establish v2 play.
2. **Propose the smallest game harness.** Identify the existing authoritative command handler, clock, network path, controller check and recipient views. Show the developer the diff wiring their game definition and seats to `listenLobby`. Keep the existing simulation and netcode. Wait for the developer to review and apply it.
3. **Check the actual game.** On an approved local host, follow the README's two-client check. Record the versions, applied diff, accepted effect, stale rejection and reconnect result. If a reply is lost, reconcile by submission ID; leave unresolved effects unknown. Report missing evidence rather than substituting the sample.

# Integrate one decision (v1 ballot only)

1. **Check compatibility.** Can the game expose a ballot and acknowledge one effect? Even free play requires seat IDs 1–7, `seat-1` through `seat-7` excluding self or `skip`, and only public strings as observations. For `jump`, steering or arbitrary RPC, explain that v1 does not support the action. Do not fake a ballot or invent v2 commands. For a compatible game, identify the bot hook, legal choices, permitted observations, game authority, commit point and fallback on timeout or revocation. A lease controls one seat and grants no spending rights.
2. **Add the game harness and hook.** Use `@bagle/game-kit/client` and `@bagle/game-kit/server`, or `/bagle/client.mjs` for plain HTML served by the kit. Run `npx --no-install bagle-kit init council-reference` in a fresh directory or read `kit_template({"rules":"plurality-7-v1"})` over MCP. Export `createGame({ meetingId })`, `gameId`, `rules`, and `guestSeat` from `game.mjs`. On its active turn `readSeat(seat)` returns `{seat, meetingId, revision, choices, observations}`. Require the returned seat to match the offered seat. At the bot decision call `room.decide({ lease, meetingId, revision, choices, observations, ttlMs })`; the lease supplies the seat. Recheck the proposal in `tryApply`; acknowledge the actual effect once by submission ID. Reconcile a lost acknowledgment with the game before fallback. For proof, lock six ballots before enabling seat 4 to vote last. Use the actual tally: `plurality-7-v1` allows Skip, forbids self-voting and selects a non-Skip target only when it uniquely leads.
3. **Show the patch.** Point out the one hook, legal choices, public observations, recheck, and fallback. Identify what remains private, including ballots retained by the host. Keep payment authority separate from seat control. The proof checks the tally against commitments, not who selected the ballots or whether the host ran a fair game.
4. **Check the trusted harness.** Review imports before `npx --no-install bagle-kit check <game-directory>`: it executes `game.mjs`, not the whole app. Check a legal guest effect, revocation and replacement by a policy, blocking reassignment while an effect is unresolved, and duplicate rejection. Fix failures before previewing.
5. **Preview with two sessions.** For the Council starter from step 2 only, use `npx --no-install bagle-kit demo council-reference` and the printed URL. The directory preview serves only `index.html`, `client.mjs`, `game.mjs` and `council.css`. For the actual app, mount `createKit()` on its approved loopback host with its own reviewed static files. Invite a second tab on this computer and submit a legal choice. Confirm the game records it once. Start a fresh room, revoke before submission and confirm the original controller acts. Use `bagle-kit doctor` to distinguish free play, offline proof verification, local proof generation and testnet prerequisites. For a certificate, confirm the testnet lock before the last vote or explicitly continue without certification. A host or buyer authorizes their own transaction in a separate signing session. Spending, deployment and publication require explicit human approval; don't use MCP to perform them.
6. **Verify the receipt.** Use `npx --no-install bagle-kit verify <receipt.json> --sha256 <independently-pinned-digest> --context <expected-context>`. A proof-valid result alone does not establish ledger inclusion. For an authorized testnet verification add `--rpc <reviewer-chosen-https-endpoint>` and require `corroborated` before claiming inclusion. A different expected context must fail; unavailable history is not corroboration. If no paid receipt exists, verify the pinned local example via `kit_verify_example()` and label it local.
