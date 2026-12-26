using System.Text.Json;
using System.Text.Json.Serialization;

namespace Bagle.Core;

public sealed record Installation(int Version, string Target, string Mode, string? Agent = null)
{
    public const string SupportedTarget = "win-x64";

    public static Installation Load(string? path)
    {
        if (path is null) return new(1, SupportedTarget, "offline");
        using var file = File.OpenRead(path);
        return JsonSerializer.Deserialize(file, ConfigurationJson.Default.Installation) ?? throw new JsonException();
    }

    public string? Check(string host, string? configFile)
    {
        if (Version != 1) return "Unsupported configuration version.";
        if (Target != SupportedTarget || host != Target) return "Unsupported host or target. This build requires Windows x64.";
        if (Mode == "offline") return Agent is null ? null : "Offline mode does not load an agent.";
        if (Mode != "docker-local") return "Unknown mode. Choose offline or docker-local.";
        if (string.IsNullOrWhiteSpace(Agent) || configFile is null) return "Provide a local agent YAML file.";

        string directory = Path.GetDirectoryName(Path.GetFullPath(configFile))!;
        string path = Path.GetFullPath(Agent, directory);
        if (!File.Exists(path) || new FileInfo(path).Length == 0) return "Missing or empty agent file.";
        string[] search = (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries);
        foreach (var entry in search)
        {
            if (File.Exists(Path.Join(entry, "docker-agent.exe")) || File.Exists(Path.Join(entry, "docker.exe"))) return null;
        }
        return "Docker Agent or Docker CLI is missing from PATH.";
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    AllowDuplicateProperties = false, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true)]
[JsonSerializable(typeof(Installation))]
internal partial class ConfigurationJson : JsonSerializerContext;
