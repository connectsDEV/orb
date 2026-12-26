using System.Runtime.InteropServices;
using System.Text.Json;
using Bagle.Core;

namespace Bagle.Cli;

public static class Command
{
    private const string Target = "win-x64";

    public static int Main(string[] args) =>
        Run(args, Console.Out, Console.Error, RuntimeInformation.RuntimeIdentifier, Environment.GetEnvironmentVariable("PATH"));

    public static int Run(string[] args, TextWriter output, TextWriter error, string host, string? searchPath = null)
    {
        try
        {
            switch (args)
            {
                case ["check"]:
                case ["check", _]:
                    string? path = args.Length == 2 ? args[1] : null;
                    var installation = path is null ? new Installation(1, Target, "offline") : Installation.Load(path);
                    var problem = installation.Validate() ?? CheckHost(installation, host, path, searchPath);
                    if (problem is not null)
                    {
                        error.WriteLine(problem);
                        return 1;
                    }
                    output.WriteLine($"Bagle {installation.Target} / {installation.Mode}: local prerequisites checked. No services or game tested.");
                    return 0;
                case ["inspect", var bundle]:
                    return Inspection.Run(bundle, output, error);
                case ["crew", ..]:
                    return Crews.CrewCommand.Run(args[1..], output, error);
                case ["runtime", ..]:
                    return Runtime.RuntimeCommand.Run(args[1..], output, error);
                case ["room"]:
                    return RoomBridge.Run(Console.In, output, error);
                default:
                    error.WriteLine("Usage: bagle check [config.json] | inspect <evidence.json|-> | crew <command> | runtime <command> | room");
                    return 2;
            }
        }
        catch (JsonException) { error.WriteLine("Invalid configuration. Expected a version 1 Bagle profile."); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error.WriteLine("Cannot read the configuration or its referenced files.");
        }
        return 1;
    }

    private static string? CheckHost(Installation profile, string host, string? config, string? searchPath)
    {
        if (profile.Target != Target || host != Target) return "Unsupported host or target. This build requires Windows x64.";
        if (profile.Agent is null) return null;

        string directory = Path.GetDirectoryName(Path.GetFullPath(config!))!;
        var agent = new FileInfo(Path.GetFullPath(profile.Agent, directory));
        if (!agent.Exists || agent.Length == 0) return "Missing or empty agent file.";
        foreach (var entry in (searchPath ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            if (File.Exists(Path.Join(entry, "docker-agent.exe")) || File.Exists(Path.Join(entry, "docker.exe"))) return null;
        }
        return "Docker Agent or Docker CLI is missing from PATH.";
    }
}
