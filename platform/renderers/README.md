# Beacon in four browser renderers

**Creator job:** replace a board without rewriting admission, private state, turn submission or reconnect. The [original Beacon lobby](../lobby/README.md) uses one DOM lane; the [pinned exercise](../../docs/beacon-v2.json) also runs without a lobby. This example adds renderer choice to that lobby and compares all four boards against the same room exercise. The rules, identities, seats and clock still belong to the public kit and the original game.

## Start locally

Use a disposable verified platform source unpack on Windows x64 with Node 26.13.1 and its npm. Keep `platform/room` and `platform/lobby` alongside `platform/renderers`. For the optional live renderer checks, review the pinned dependencies in `platform/renderers/package-lock.json` and authorize their download before running these commands from `platform/renderers`:

```sh
node install.mjs
node host.mjs
```

The first command uses `npm ci` with a temporary cache and configs, public npm integrity pins and no lifecycle scripts, optional downloads, audit or funding. The two first-party packages are relative source links. Only the Windows esbuild executable is needed; there is no postinstall bootstrap, CDN, browser download or global install. The host bundles the trusted examples in memory and prints one live lobby and four separate, single-use loopback checks. Stop it with Ctrl+C after the checks finish. Discard the unpack and browser sessions. Do not publish bundles or retain admission codes, session storage or raw private responses.

### Play with two renderers

1. Open **Live lobby** twice in independent Chromium tabs (new blank tabs, not a duplicate of an admitted tab). Choose **Phaser** for Ada and **Three.js** for Bo. Enter each name, opt in, then **Find public match** in order. The first participant is host. Alternatively create a private room and use a fresh player invite.
2. **Mark ready** in each; Ada chooses **Start match**. Check `L:1` and `R:1`, both at 4. Push in both before the same three-second deadline; expect 4. On a fresh turn push only on the right. Before resolution Bo alone sees `push (applied)` and `Private RPC · intentRecorded` for that turn. Ada must receive neither Bo's intent nor its submission ID, receipt or event. After resolution expect 5, distances 5 and 3. Choices are disabled after a submission, while busy, and without active control.
3. While playing, **Disconnect**, **Remount**, then **Resume seat or view** within 15 seconds. Repeat with the other tab. Disconnection clears the game panel. Check the same generation, current position, private distance, and the last matching notification. Within the same turn a recorded choice remains locked; crossing a deadline opens the next turn instead. The host may change on disconnect. The game clock never pauses.
4. Switch one tab to **React**, the other to **JavaScript**. Remount several times. In Chromium's Network panel, filter `api/action`: each tap should produce one POST, no additional POST on remount and one matching outcome. Compare the two panels again. At a narrow touch-emulated viewport (e.g. 360 × 800), tap **Push** or **Hold** on a fresh turn. The controls wrap; no canvas gestures, mouse hover or keyboard required. Close or leave the room after play. Use fresh sessions for another game.

### Compare against the fixture

Open each printed **Replacement seat** URL in turn and press **Run pinned transcript**. Keep the running page in the foreground. Cy is the named replacement renderer; Ada, Bo and Dee use the other three, rotated so each renderer occupies every role across four runs. These are separate participant clients inside one **trusted synthetic test page**, not isolated user profiles. Never hand that page to a player. The live lobby above is the separate-session check.

Expected per URL: `Matched 45 steps, 6 applied effects and 7 variants.` Check the restored main finish at 8, winner R, Ada:1 and Cy:2. The public history should show cancellation at 4, replacement progress to 5 and then 6, 7, 8. The revoked push is a command denial, not a public intent disclosure. The driver compares observed pushes and snapshots, including the drawn cell (DOM, canvas pixel or projected SVG marker), authority, winner, choices and own intent. It checks the same ordered effect receipts, replay, rejection and timeout cases as the original harness. Main directed RPC / outcome counts are printed by role: Ada 1/1, Bo 1/1, Cy 4/4, Dee 0/0. Require both the final page verdict and the counts. Detailed diagnostics stay on the local host.

```sh
node --test receipt.test.mjs ../lobby/lobby.test.mjs ../room/beacon/replay.test.mjs
```

The HTTP checks cover concurrent duplicate requests, disconnect and recovery, hidden opposing state, expiry and replacement. A notification with the wrong seat, submission, turn or terminal status must not certify an intent. They do not exercise pixels or touch. The browser checks are local synthetic evidence only, not native, hosted, physical-device, independent creator or human acceptance. Record the browser, package versions and limitations with each result.

## Copy the integration

Starting from the [two-package consumer](../lobby/consumer.mjs), the host change is to supply your page assets and select one declared game event. `openBeaconLobby` is the first-party example around `listenLobby`, not another SDK. The conformance driver is test-only.

```diff
-const lobby = await openBeaconLobby(kit);
+const lobby = await openBeaconLobby(kit, { assets, privateEvent: 'intentRecorded' });
```

On the page, replace the original `ui/beacon.mjs` mount with:

```js
import { mountLobby } from '@bagle/lobby/client';
import { mountBeacon } from './board.mjs';

const stop = mountLobby(document.querySelector('main'), {
  mountGame: mountBeacon('JavaScript'),
});
// Call stop() before replacing the component or reloading the module.
```

`live.mjs` shows a complete replacement cycle. Keep an unsubmitted entry draft in memory for the same tab only: pass the return value of `stop()` as `draft` to the next `mountLobby`. Never export it or log it; it can contain a one-time invitation. `mountGame(container, submit, signal)` returns an update function. The signal aborts when the lobby unmounts. Render only this recipient's view; pass `submit(choice, turn)` the displayed turn. A game scene needs only `place(cell)`, `destroy()` and, for this exercise, `read()` to inspect the displayed result. `plain.mjs` is the dependency-free lane; keep just that import and entry in `board.mjs` for a DOM-only starter. React unmounts its root. Three.js uses its SVG renderer with meshes and an orthographic camera and disposes the geometry and material. Phaser runs a Canvas scene in a disposable same-origin frame so its document listeners die with the frame. Only that document opts into self-framing and data images for Phaser's built-in textures.

`state.mts` is the typed translation: Beacon's `distanceToHome`, legal choices, turn and `intentRecorded` shape are game-specific. With `privateEvent` set, the lobby keeps the latest matching room delivery on that membership and authority as `game.private.event`, not an event stream. Polling the same state does not mean a second effect. Match the notification to an **applied** `you.receipt` before displaying success. No event is a command or an authorization. Another game supplies its own schema, interaction, assets and end conditions; it need not use Beacon, the test driver or these renderer packages.
