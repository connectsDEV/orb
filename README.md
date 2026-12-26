# Bagle

Bagle is for people who want to play a private multiplayer round with AI filling the other seats. The game-independent tools do not launch a game or verify a live match.

## How to run

Use Windows x64 and .NET SDK 11.0.100. From this checkout:

```powershell
dotnet restore Bagle.slnx --locked-mode
dotnet run --project src/Bagle.Cli --no-restore -- check examples/offline.json
dotnet run --project src/Bagle.Cli --no-restore -- inspect evidence/synthetic.json
```

`check` without a file uses the offline profile. No environment variables, wallet, game or paid key are required. The supported target is `win-x64`; other platforms are not validated. To check the presence of local Docker tooling, set `mode` to `docker-local` and `agent` to a nonempty YAML file's path relative to your local configuration file. Use a `*.local.json` file and never put credentials in the profile. This is a file and executable presence check, not a YAML audit or a connection test.

`inspect` checks whether a receipt bundle can be read under the evidence contract. It does not query the network or establish that a payment or a match happened. `evidence/synthetic.json` is invented example data, not Stellar evidence.

## Building the native command

Install the Visual Studio C++ desktop workload with MSVC 14.51.36231 and Windows SDK 10.0.26100.0. The native build script selects and checks those versions. After locked restore:

```powershell
dotnet test Bagle.slnx --no-restore
./publish.cmd
./artifacts/native/bagle.exe check
```

Successful restore, tests, publish and `check` each exit 0. The executable prints `Bagle win-x64 / offline: local prerequisites checked. No services or game tested.` A missing file, unsupported target or missing prerequisite exits 1; invalid command syntax exits 2.
