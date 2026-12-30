# Private local operations desk

Use Node 26.13.1 from the private checkout with the existing locked `platform/releases` and `tools/stellar` dependencies staged by the host. No provider, certificate, wallet, model key or network setup. The only build choices are the two reviewed Beacon revisions in the [trusted studio](../releases/README.md). No executable, game or file path is accepted from the browser.

```sh
node --test platform/console/console.test.mjs
node platform/console/server.mjs
```

Keep the terminal open. Open the printed loopback URL in three **fresh** tabs or isolated browser contexts, not duplicated tabs. Match each displayed tab code in the trusted terminal, substituting that tab's code below. Do not approve a code received from another application. Codes expire after two minutes; tab grants last up to 15 minutes and are capped by the studio deadline shown in the header. Refreshing the page retains the tab's scope. Use **New code** if tab access has expired. When the studio expires, export evidence, quit and restart the host. A successful operation with missing telemetry is not a reason to repeat it.

```text
allow <creator-code> creator alpha beta
allow <operator-code> operator alpha
allow <player-code> player alpha
```

Choose **Enter workspace** in each. These are separate grants, not a role switcher. Only explicitly delegated projects appear. The local host provisions one returning guest per project; approving another player tab for that project grants control of that **same** guest. Keep the terminal private. Never publish codes, browser storage or private recovery files. This is a disposable, trusted, single-host exercise, not authentication for a hosted service.

## Run from empty

Use **Refresh** when switching tabs. Each view is a timestamped snapshot; after 30 seconds the header marks it stale. Active users count joined player identities in open rooms, not browser tabs, previews or agents. The project clock is controlled: a turn advances the match to its next deadline, and completion advances to the event's UTC close. One season window and room at a time per project. The sponsor offer uses real time.

1. **Creator** — inspect both empty projects. Return to Alpha. In **Builds**, build 1.0.0. Request **Private preview**. Open the link in a new tab, enter its separate one-time code, and play. Return and refresh. **Stage**, request another preview and repeat the independent browser read. Refresh and **Promote build**. Both checks are required. Staging and promotion revoke the prior preview. The active build's **Private play link** is a live *local* admission; finish that solo session before retiring a draining build. Do not share this link or its code.
2. **Creator** — in **Content** enter `winter`, 3 points, price 125 (USD cents), crest. Try an invalid negative price first. Publish and **Promote winter**. Price is versioned catalog metadata, never a purchase. In **Events & rooms** schedule season `winter-cup`, event `opening`, 90 seconds. Activate. **Operator** — refresh and **Open room**. **Player** — refresh, **Join room**, then **Push**. **Creator** — refresh; inspect the build and content pin, controller generation, score, active count and save revision.
3. **Creator** — grant `welcome`, crest, quantity 2, outside checkout. Submit the exact same grant twice, then try changing its quantity without changing the ID. **Player** — refresh and **Recover my guest save** to replace the identity session. Check quantity 2 and the recorded score. **Operator** — check that no inventory, grants, save history or grant log is visible. **Creator** — Beta must remain empty. The Node checks also send forbidden requests directly.
4. **Creator** — repeat both release checks for 1.0.1, promote it, publish `spring` at 9 points and promote that content. The current event still shows the old build and `winter`. **Suspend project**; a player turn must now be unavailable. Suspension pauses admissions, match play and dispatch, not existing independent solo previews or recovery. Pick 1.0.1, **Roll back build**, then **Retire build** once drained. Promote `winter` for future events and **Resume project**. **Player** — play another turn and compare the score with the old rules.
5. **Player** — **Delegate seat to local agent**, read the synthetic terms and **Consent to one attempt**. **Operator** — refresh and **Run interrupted attempt** within the two-minute offer window. The last good agent sample freezes before a measured proposal reaches game commit. **Stop** while stale, then **Investigate original**. Compare the original IDs, measured tariff and unknown effect. **Recover without replay** lets the original proposal expire, reconciles the journal and settles the synthetic allocation. Inspect the rejected effect, additional tariff, settlement fees, intervention duration and refund. **Hand back to player**. **Player** — refresh and play a free turn under the new generation. **Operator** — **Advance to close & complete**. Check completed status, zero active users and the preserved progress in the other tabs. To exercise permanent event Stop separately, schedule another season with fresh IDs and use **Stop event permanently**.
6. In the host terminal enter `export alpha opening`. This writes a new cut of the adapter's charges, independent room evidence and role-limited intervention history under the disposable host directory. In a second terminal use the two printed paths in order, **before quitting**:

   ```sh
   node platform/sponsor/reconcile.mjs "<charges path>" "<effects path>"
   ```

   Compare the CLI's synthetic 37 authorized, 63 refunded, one rejected and zero accepted/unknown submissions with the desk. Check `interventions` for the single dispatch, Stop, investigation, recovery elapsed time and extra costs. This checks internal consistency, not a provider invoice, payment or live ledger. Read only the scoped redacted cut, not the private journals.

**Boundary checks:** In a fresh project, build 1.0.1 first. The next build is unavailable until promotion. Publish and schedule on that revision, then join: the seat is R, home is 8, and Push moves from 4 to 5. Revision 1.0.0 uses L and home 0. A missing guest session makes stats unavailable; recover the guest to see them again. If a sponsored attempt is denied or late and the meter confirms no submission, hand back directly rather than attempting another dispatch. Unknown delivery still requires investigation.

For desktop and narrow Chromium checks, use a wide viewport and 360 × 800. Navigate from the skip link using Tab/Shift+Tab, Enter, Space and arrow keys. Exercise project and version selection, the preview link, numeric validation, consent, Stop and recovery without pointer input. Check visible focus, announcements, wrapping of artifact IDs, no horizontal page scroll, empty states and stale labels. These checks are not a human or device trial.

Use `quit` in the host terminal after reconciliation. The project stores, release listeners and exported cuts are temporary. A settled synthetic practice allocation is removed on close. If interrupted or cancelled before settlement, follow the [private practice recovery procedure](../practice/README.md) using the recorded room ID; retain the original protected evidence and do not issue a second attempt. There is no live operation or project restoration command in the desk.

## Reconcile simulated revenue and service cost

Only for a permitted private fixture run with the locked kit SDK and proof verifier. No wallet or provider. Do not supply real keys. The service room, the returning event guest and the checkout buyer are **separate**. One controlled season checkout and one incident per project per host session.

1. Pair a fourth fresh tab with `allow <code> sponsor alpha`. In the creator tab schedule an event, choose **Run two orders** for its season, then **Prepare service room**. The two ordinary lantern orders use disposable local approvals and a synthetic archive; expired orders recover by lookup. The receipt IDs, grant revisions, split and fixture fees are not verified revenue. The original local proof is checked independently; it does not authorize either order.
2. Refresh the sponsor and player tabs. Inspect both maximums, tariff, scope and route. Choose **Fund and consent** as sponsor and **Consent to both decisions** as player. Either can revoke with **Stop service**. These grants do not apply to a live match.
3. Refresh as operator. **Run metered incident** confirms the first effect and interrupts the second after measurement. Expand the two decisions. Check stale delivery, the unpriced provider lines and the held amount. Use **Stop service**, then **Recover service without resend**. The allocation journal reopens; the stopped late response must not reach the room. Expect 41 measured, 35 authorized and settled, 65 returned, one accepted decision and one non-submission. No provider invoice or USD settlement follows from a simulated close.
4. In the private terminal enter `accounts alpha`. Keep the SHA-256 separately from the redacted file. Before quitting, run `node platform/console/accounts.mjs <path> <trusted-sha256>` and compare the sales and service reports with the desk. This checks the supplied cut and joins, not the identity of a third-party exporter. Stop on a mismatch. Do not dispatch again.
