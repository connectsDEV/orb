using System.Runtime.InteropServices;
using static Bagle.Crews.CrewFiles;

namespace Bagle.Crews;

public static class CrewCommand
{
    private const string Usage = """
        bagle crew link <crew.json>
        bagle crew lock-id <crew-lock.json>
        bagle crew open <link-or-link-file> <bundle-directory> --trust <local-trust.json>
            [--local <local-lock.json>] [--grants <local-grants.json>] [--accept <review-id>] [--lobby <new-lobby.json>]
        bagle crew import <companion.json> <bundle-directory>
        bagle crew export <bundle-directory> <companion-digest> <new-companion.json>
        bagle crew remix <bundle-directory> <replace-cast-id> <imported-companion-digest> <new-bundle-directory>

        A link resolves only the named local bundle; it grants nothing. A lock ID is a fingerprint, not approval.
        Select --trust independently of the link. The trust file pins the frozen lock and approved artifact origins;
        artifact bytes are stored next to it under artifacts/<sha256>.bin.
        If a reviewed setup requests capabilities, --grants needs a separate local JSON file with version: 1,
        profile: <lock-id>, and capabilities: [{slot, scope}], exactly matching the reviewed selections.
        """;

    public static int Run(string[] args, TextWriter output, TextWriter error) =>
        Run(args, output, error, RuntimeInformation.RuntimeIdentifier);

    internal static int Run(string[] args, TextWriter output, TextWriter error, string host)
    {
        try
        {
            switch (args)
            {
                case ["--help"] or ["help"]:
                    output.WriteLine(Usage);
                    return 0;
                case ["link", var preset]:
                    output.WriteLine(LinkPrefix + CrewDigest(Crew(preset)));
                    return 0;
                case ["lock-id", var locker]:
                    var profile = Read(locker, Json.CrewLock);
                    Version(profile.Version);
                    output.WriteLine(LockDigest(profile));
                    return 0;
                case ["open", var link, var bundle, ..] when args.Length >= 5:
                    return Open(args, link, bundle, host, output, error);
                case ["export", var bundle, var digest, var destination]:
                    Create(destination, ResolveCompanion(bundle, digest), Json.CompanionPreset);
                    output.WriteLine($"Exported companion {digest}.");
                    return 0;
                case ["import", var companion, var bundle]:
                    Import(companion, bundle, output);
                    return 0;
                case ["remix", var bundle, var replace, var digest, var destination]:
                    Remix(bundle, replace, digest, destination, output);
                    return 0;
                default:
                    error.WriteLine(Usage);
                    return 2;
            }
        }
        catch (Exception exception) when (exception is IOException or InvalidDataException or UnauthorizedAccessException
            or ArgumentException or System.Text.Json.JsonException)
        {
            error.WriteLine(exception.Message);
            return 1;
        }
    }

    private static int Open(string[] args, string link, string bundle, string host, TextWriter output, TextWriter error)
    {
        var options = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var i = 3; i < args.Length; i += 2)
        {
            if (i + 1 == args.Length || args[i] is not ("--trust" or "--local" or "--grants" or "--accept" or "--lobby")
                || args[i + 1].StartsWith("--", StringComparison.Ordinal) || !options.TryAdd(args[i], args[i + 1]))
            {
                error.WriteLine(Usage);
                return 2;
            }
        }
        if (!options.TryGetValue("--trust", out var trust) || options.ContainsKey("--lobby") && !options.ContainsKey("--accept"))
        {
            error.WriteLine(Usage);
            return 2;
        }
        CrewReception.Open(link, bundle, trust, options.GetValueOrDefault("--local"), options.GetValueOrDefault("--grants"),
            options.GetValueOrDefault("--accept"), options.GetValueOrDefault("--lobby"), host, output);
        return 0;
    }

    private static void Import(string file, string bundle, TextWriter output)
    {
        var companion = Companion(file);
        var digest = CompanionDigest(companion);
        var destination = CompanionPath(bundle, digest);
        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        if (File.Exists(destination))
            ResolveCompanion(bundle, digest);
        else
            Create(destination, companion, Json.CompanionPreset);
        output.WriteLine($"Imported companion {companion.Id}: {digest}");
    }

    private static void Remix(string bundle, string replace, string digest, string destination, TextWriter output)
    {
        var crew = Crew(Path.Combine(bundle, "crew.json"));
        var replacement = ResolveCompanion(bundle, digest);
        var index = Array.FindIndex(crew.Cast, entry => entry.Id == replace);
        Check(index >= 0, "No cast member with that identity.");
        Check(!crew.Cast.Where((_, i) => i != index).Any(entry => entry.Id == replacement.Id),
            "The replacement identity is already in this crew.");
        Check(crew.Cast[index].Digest != digest, "Remix requires a different companion revision.");
        var previous = crew.Cast[index];
        crew.Cast[index] = new(replacement.Id, digest);
        var remixed = crew with { Campaign = null };
        var companions = remixed.Cast.Select((entry, i) => i == index ? replacement : ResolveCastCompanion(bundle, entry)).ToArray();
        Check(!Directory.Exists(destination), "Remix destination must be a new directory.");
        Directory.CreateDirectory(Path.Combine(destination, "companions"));
        for (var i = 0; i < companions.Length; i++)
            Create(CompanionPath(destination, remixed.Cast[i].Digest), companions[i], Json.CompanionPreset);
        Create(Path.Combine(destination, "crew.json"), remixed, Json.CrewPreset);
        var link = LinkPrefix + CrewDigest(remixed);
        using var file = new FileStream(Path.Combine(destination, "crew.link"), FileMode.CreateNew, FileAccess.Write);
        using var writer = new StreamWriter(file);
        writer.WriteLine(link);
        output.WriteLine($"Replaced {previous.Id} with {replacement.Id}. The new revision needs its own approved crew lock.");
        output.WriteLine(link);
    }
}
