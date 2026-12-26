using System.Runtime.InteropServices;
using System.Text.Json;
using Bagle.Core;

namespace Bagle.Cli;

public static class Command
{
    public static int Main(string[] args) => Run(args, Console.Out, Console.Error, RuntimeInformation.RuntimeIdentifier);

    public static int Run(string[] args, TextWriter output, TextWriter error, string host)
    {
        if (args is not (["check"] or ["check", _]))
        {
            error.WriteLine("Usage: bagle check [config.json]");
            return 2;
        }

        try
        {
            string? path = args.Length == 2 ? args[1] : null;
            var installation = Installation.Load(path);
            var problem = installation.Check(host, path);
            if (problem is not null) error.WriteLine(problem);
            else
            {
                output.WriteLine($"Bagle {installation.Target} / {installation.Mode}: local prerequisites checked. No services or game tested.");
                return 0;
            }
        }
        catch (JsonException) { error.WriteLine("Invalid configuration. Expected a version 1 Bagle profile."); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error.WriteLine("Cannot read the configuration or its referenced files.");
        }
        return 1;
    }
}
