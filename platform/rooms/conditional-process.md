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

## Recover the original Bellwake B room across local workerd processes

This is a separate Windows x64 loopback exercise, not a public endpoint or a Linux cluster. The original game modules remain unchanged. Each process has a private SQLite workspace; only a conditional object can commit the room and game together. A Node fixture provides an in-memory SQLite CAS store over HTTP. Its observed timings include receiving the body and committing to that store, not remote service or cloud durability.

1. After separate build approval, use Node 26.13.1 and immutable copies of the approved Bellwake B directory and pinned executables from the room lock (`@esbuild/win32-x64` 0.28.2 and `@cloudflare/workerd-windows-64` 1.20261223.1). Run `node conditional-build.mjs <tools> <game> <new-directory>` here. Review the printed four-file stamp independently.
2. With separate operating approval, import `rehearseConditionalWorkers` from `conditional-rehearsal.mjs`. Pass `{tools, directory, stamp, expiresAtMs, signal}` with absolute immutable tool and bundle paths, trusted stamp, exclusive deadline at most three minutes away and an abort signal. Allow 30 seconds for the transcript after both workers start. Require a fresh single-use reservation, supervisor process lifetime bound, dedicated private scratch directory and numeric loopback only. Distinct control, player and object grants stay private. No accounts, billing, hosted client or remote scope.
3. Require an invalid greeting refused before admitting a player, a real seat and an observed move. Five pulses must not write. A lost acknowledgment after commit must interrupt both sockets. Only the successor can restore the seat and deliver the pending receipt; replay cannot take another turn. A previously failed owner's refusal is not independent proof of a healthy stale owner's fence; test that case separately in Node. Keep only a redacted report and confirm all processes and scratch paths were removed. A missing result is unknown, never permission to retry an external effect.
