using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Bagle.Crews;

internal sealed record GameSetup(string Id, string Mode, string Map, int Seats, string Harness);
internal sealed record CastEntry(string Id, string Digest);
internal sealed record CrewPreset(int Version, string Title, GameSetup Game, CastEntry[] Cast, string? Campaign);
internal sealed record Persona(string Name, string Voice, string Trust, string Risk);
internal sealed record Preference(string Id, string? Revision, bool Required);
internal sealed record CompanionPreset(int Version, string Id, Persona Persona, Preference Runtime, Preference Model,
    Preference[] Skills, Preference[] Tools);
internal sealed record Pin(string Kind, string Id, string Source, string Revision, string Digest, string Target);
internal sealed record Scope(string[] Tools, string[] Destinations, string[] Data)
{
    public bool IsEmpty() => Tools.Length == 0 && Destinations.Length == 0 && Data.Length == 0;
    public bool Matches(Scope other) => Tools.SequenceEqual(other.Tools) && Destinations.SequenceEqual(other.Destinations)
        && Data.SequenceEqual(other.Data);
}
internal sealed record Selection(string Slot, Pin? Pin, Scope Scope);
internal sealed record CrewLock(int Version, int Policy, string Crew, string Target, string OnInterruption, Selection[] Selections);
internal sealed record Trust(int Version, string Frozen, Pin[] Approved);
internal sealed record Grant(string Slot, Scope Scope);
internal sealed record Grants(int Version, string Profile, Grant[] Capabilities);
internal sealed record PrivateLobby(int Version, Guid Id, string Visibility, string ProfileKind, string Crew, string Profile, GameSetup Game,
    string OnInterruption, LobbySeat[] Roster, string? CampaignReference, bool SponsorEligible);
internal sealed record LobbySeat(int Number, string Occupant, CastEntry? Companion);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow, RespectRequiredConstructorParameters = true,
    RespectNullableAnnotations = true, AllowDuplicateProperties = false)]
[JsonSerializable(typeof(CrewPreset))]
[JsonSerializable(typeof(CompanionPreset))]
[JsonSerializable(typeof(CrewLock))]
[JsonSerializable(typeof(Trust))]
[JsonSerializable(typeof(Grants))]
[JsonSerializable(typeof(PrivateLobby))]
internal sealed partial class CrewJson : JsonSerializerContext;

internal static class CrewFiles
{
    public const string LinkPrefix = "bagle:crew:v1:";
    public static readonly CrewJson Json = CrewJson.Default;

    public static T Read<T>(string path, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> type)
    {
        using var file = File.OpenRead(path);
        Check(file.Length <= 1024 * 1024, $"Data file too large: {path}");
        return JsonSerializer.Deserialize(file, type) ?? throw new InvalidDataException($"Missing object: {path}");
    }

    public static CrewPreset Crew(string path)
    {
        var crew = Read(path, Json.CrewPreset);
        Version(crew.Version);
        Text(crew.Title);
        Token(crew.Game.Id);
        Token(crew.Game.Mode);
        Token(crew.Game.Map);
        Token(crew.Game.Harness);
        Check(crew.Game.Seats is >= 2 and <= 32 && crew.Cast.Length == crew.Game.Seats - 1,
            "Crew must fill every seat except the human seat.");
        Check(crew.Cast.All(entry => entry is not null), "Missing cast entry.");
        Unique(crew.Cast.Select(entry => entry.Id));
        foreach (var entry in crew.Cast)
        {
            Token(entry.Id);
            Digest(entry.Digest);
        }
        if (crew.Campaign is not null)
            Token(crew.Campaign);
        return crew;
    }

    public static CompanionPreset Companion(string path)
    {
        var companion = Read(path, Json.CompanionPreset);
        Version(companion.Version);
        Token(companion.Id);
        Text(companion.Persona.Name);
        Text(companion.Persona.Voice);
        Text(companion.Persona.Trust);
        Text(companion.Persona.Risk);
        PreferenceFields(companion.Runtime);
        PreferenceFields(companion.Model);
        Preferences(companion.Skills);
        Preferences(companion.Tools);
        return companion;
    }

    public static string CrewDigest(CrewPreset crew) => Hash(JsonSerializer.SerializeToUtf8Bytes(crew, Json.CrewPreset));
    public static string CompanionDigest(CompanionPreset companion) =>
        Hash(JsonSerializer.SerializeToUtf8Bytes(companion, Json.CompanionPreset));
    public static string LockDigest(CrewLock profile) => Hash(JsonSerializer.SerializeToUtf8Bytes(profile, Json.CrewLock));
    public static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    public static string CompanionPath(string bundle, string digest)
    {
        Digest(digest);
        return Path.Combine(bundle, "companions", digest + ".json");
    }

    public static CompanionPreset ResolveCompanion(string bundle, string digest)
    {
        var companion = Companion(CompanionPath(bundle, digest));
        Check(CompanionDigest(companion) == digest, $"Altered companion preset: {digest}.");
        return companion;
    }

    public static CompanionPreset ResolveCastCompanion(string bundle, CastEntry entry)
    {
        var companion = ResolveCompanion(bundle, entry.Digest);
        if (companion.Id != entry.Id)
            throw new InvalidDataException($"Cast identity mismatch: {entry.Id}.");
        return companion;
    }

    public static void Create<T>(string path, T value, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> type)
    {
        using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write);
        JsonSerializer.Serialize(file, value, type);
    }

    public static string LinkDigest(string linkOrFile)
    {
        if (!linkOrFile.StartsWith("bagle:", StringComparison.Ordinal))
        {
            Check(!linkOrFile.Contains("://", StringComparison.Ordinal)
                && !linkOrFile.StartsWith(@"\\", StringComparison.Ordinal)
                && !linkOrFile.StartsWith("//", StringComparison.Ordinal), "Use a local crew link file, not a network location.");
            using var file = File.OpenRead(linkOrFile);
            Check(file.Length <= 128, "Crew link file too large.");
            using var reader = new StreamReader(file);
            linkOrFile = reader.ReadToEnd().TrimEnd('\r', '\n');
        }
        Check(linkOrFile.StartsWith(LinkPrefix, StringComparison.Ordinal), "Unsupported crew link.");
        var digest = linkOrFile[LinkPrefix.Length..];
        Digest(digest);
        return digest;
    }

    public static void Validate(Pin pin)
    {
        Check(pin.Kind is "harness" or "runtime" or "model" or "skill" or "tool", "Unknown artifact kind.");
        Token(pin.Id);
        Text(pin.Source);
        Token(pin.Revision);
        Digest(pin.Digest);
        Token(pin.Target);
    }

    public static void Validate(Scope scope)
    {
        ScopeValues(scope.Tools, Token);
        ScopeValues(scope.Destinations, Text);
        ScopeValues(scope.Data, Token);
    }

    public static void Version(int version) => Check(version == 1, "Unsupported format version.");
    public static void Digest(string value) => Check(value.Length == 64 && value.All(c => char.IsAsciiHexDigitLower(c)),
        "Expected a lowercase SHA-256 digest.");
    public static void Token(string value) => Check(value.Length is > 0 and <= 100
        && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.'), "Invalid identifier.");
    public static void Text(string value) => Check(value.Length is > 0 and <= 500 && !value.Any(c =>
        char.IsControl(c) || char.GetUnicodeCategory(c) == System.Globalization.UnicodeCategory.Format), "Invalid public text.");
    public static void Unique(IEnumerable<string> values)
    {
        var known = new HashSet<string>(StringComparer.Ordinal);
        foreach (var value in values)
            Check(known.Add(value), "Duplicate identifier or value.");
    }
    public static void Check(bool allowed, string reason)
    {
        if (!allowed)
            throw new InvalidDataException(reason);
    }

    private static void ScopeValues(string[] values, Action<string> validate)
    {
        Check(values.Length <= 32, "Too many capability values.");
        foreach (var value in values)
        {
            Check(value is not null, "Missing capability value.");
            validate(value!);
        }
        Unique(values);
    }

    private static void Preferences(Preference[] values)
    {
        Check(values.Length <= 32 && values.All(p => p is not null), "Invalid preference list.");
        foreach (var value in values)
            PreferenceFields(value);
        Unique(values.Select(p => p.Id));
    }

    private static void PreferenceFields(Preference preference)
    {
        Token(preference.Id);
        if (preference.Revision is not null)
            Token(preference.Revision);
    }
}
