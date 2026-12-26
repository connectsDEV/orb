# Bagle

Bagle is for people who want to play a private multiplayer round with AI filling the other seats. The game-independent command currently checks local setup. It does not launch a game, contact a provider or verify a live match.

## How to run

Use Windows x64 and .NET SDK 11.0.100. From this checkout:

```powershell
dotnet restore Bagle.slnx --locked-mode
dotnet run --project src/Bagle.Cli --no-restore -- check examples/offline.json
```

`check` without a file uses the offline profile. No environment variables, wallet, game or paid key are required. The supported target is `win-x64`; other platforms are not validated. To check the presence of local Docker tooling, set `mode` to `docker-local` and `agent` to a nonempty YAML file's path relative to your local configuration file. Use a `*.local.json` file and never put credentials in the profile. This is a file and executable presence check, not a YAML audit or a connection test.

## Building the native command

Install the Visual Studio C++ desktop workload and Windows SDK. The first target uses MSVC 14.51 and Windows SDK 10.0.26100.0. Build and exercise the solution:

```powershell
dotnet test Bagle.slnx --no-restore
dotnet publish src/Bagle.Cli -c Release -r win-x64 --no-restore -o artifacts/native
./artifacts/native/bagle.exe check
```
