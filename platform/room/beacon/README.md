# Beacon room conformance example

Beacon is an original, offline fixture for the public `@bagle/room` client and `@bagle/room/node` loopback host. It is not a hosted service, playtest, or game-engine qualification. Use the repository's pinned `docs/beacon-v2.json` as input; the package does not carry a second transcript.

Node hosts can import `beacon`, `beaconBuild`, `beaconDefinition`, `createBeaconGame` and `openBeaconGameStore` from `@bagle/room/beacon` without importing room internals. The [lobby example](../../lobby/demo.mjs) shows the original game running behind a ready check and a delayed spectator surface.

## Run from the repository root

Use Node 26.13.1 or later:

```sh
node --test platform/room/beacon/clean.test.mjs platform/room/beacon/recovery.test.mjs platform/room/beacon/replay.test.mjs
node platform/room/beacon/replay.mjs docs/beacon-v2.json > node-result.json
node platform/room/beacon/browser-host.mjs docs/beacon-v2.json browser-result.json
```

Open the printed loopback URL and click **Run pinned transcript**. Dee is a spectator using the same client and local carrier. The page checks its rendered lane, controllers, turn, and winner through the main run and all seven independent variants, then returns to the main finish. It shows only public projections, case labels, totals, and generic failure messages.

The second browser argument is optional. It names a **new host-side file**, never a download URL. The full comparison report contains private synthetic intents and effect attribution; keep it in a host-only directory. The driver uses exclusive creation and requests `0600` permissions on POSIX. On Windows, use a directory with an owner-only ACL. Existing files are not overwritten. Without a path no report file is written. Detailed failure diagnostics stay in the launching terminal. Stop the local browser driver with Ctrl+C when finished.

## Use the independent .NET game harness

With the repository's .NET 11 toolchain and the local conformance assembly built at `platform/room/dotnet/bin/Debug/net11.0/Beacon.Conformance.dll`:

```sh
node platform/room/dotnet/replay.mjs docs/beacon-v2.json platform/room/dotnet/bin/Debug/net11.0/Beacon.Conformance.dll > dotnet-result.json
node platform/room/dotnet/replay.mjs docs/beacon-v2.json platform/room/dotnet/bin/Debug/net11.0/Beacon.Conformance.dll --browser native-browser-result.json
node platform/room/beacon/compare.mjs docs/beacon-v2.json node-result.json browser-result.json dotnet-result.json native-browser-result.json
```

The browser flag reuses Dee's spectator surface with the .NET game harness behind the public room host. The comparator checks observed rows, ordered effects, and variants; it does not require matching random IDs or clock jitter.

## Exercise the packed JS and TS consumers without installing dependencies

PowerShell, from the repository root:

```powershell
$env:BEACON_PIN = (Resolve-Path docs/beacon-v2.json).Path
$work = Join-Path ([IO.Path]::GetTempPath()) ('beacon-' + [guid]::NewGuid())
$pkg = Join-Path $work 'node_modules/@bagle/room'
New-Item -ItemType Directory -Force $pkg | Out-Null
$archive = (npm pack ./platform/room --offline --ignore-scripts --pack-destination $work --json | ConvertFrom-Json).filename
tar -xf (Join-Path $work $archive) -C $pkg --strip-components 1
Copy-Item "$pkg/beacon/clean.test.mjs","$pkg/beacon/clean-consumer.mts" $work
node --test "$work/clean.test.mjs" "$pkg/beacon/recovery.test.mjs" "$pkg/beacon/replay.test.mjs"
```

If a TypeScript compiler is already available, check the clean typed client with `tsc --noEmit --strict --module nodenext "$work/clean-consumer.mts"`. The clean station game exercises its own state and directed event without importing Beacon game code.
