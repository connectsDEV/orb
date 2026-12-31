# Private: conditional room owned-process cut

Do not run until the separately reviewed pre-run package and exact owner decision required by [Rehearse distributed self-hosting and object failover](https://github.com/brianzilla/orbit/issues/126#issuecomment-8259451061) are recorded and current. Bind the revision and hashes of the Node executable, operative source, installed kit `ws` and lock, and the exact command and parameters. Approve the IPv4 loopback sockets, owned child stop, disposable local state, operator, expiry, abort/unknown handling, teardown and disclosure separately from any distributed exercise. No upstream game, installation, credentials, external network, fees or deployment are needed or allowed.

After authorization, use `--owned-normal-exit` in place of `--owned-action-commit-cut` below to exercise only the checkpoint, journal and normal socket/child teardown controls. The full command also runs these first and must observe a clean child exit before starting the separate interrupted pair. The normal control never sends a signal to a child.

From the checkout root with the reviewed Node and installed kit dependency, the only hard-stop opt-in is this exact pair of environment value and per-case argument (PowerShell):

```powershell
$env:BAGLE_CONDITIONAL_PROCESS_CUT = 'after-action-commit'
try {
  node platform/rooms/conditional-process.test.mjs --owned-action-commit-cut
} finally {
  Remove-Item Env:BAGLE_CONDITIONAL_PROCESS_CUT
}
```

The parent opens an actual WebSocket to the first-party Signal Stack room on `127.0.0.1` and sends one action. The first child reports its barrier only after the SQLite CAS commits; it cannot return the action reply while parked at the barrier. The parent may hard-stop only that child, through its own `spawn` handle after verifying the barrier, and must observe the participant socket close without a reply. No other process is hard-stopped. A fresh child with a new port opens the same disposable SQLite file. The participant must recover the same seat and a single committed effect, and the host must process the recovered wake. Reused, substituted, and stale-authority requests are checked independently. The fixture uses a controlled room clock; it does not measure outage, p95, costs, distributed behavior, or spend.

If the barrier, socket loss or recovery evidence is missing, record the failure or unknown cut and do not retry automatically. Teardown closes only the fixture-owned sockets and children and removes only its scratch directory. Keep only the approved redacted evidence; do not publish participant routes or raw wire payloads.
