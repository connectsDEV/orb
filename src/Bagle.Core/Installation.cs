using System.Text.Json;
using System.Text.Json.Serialization;

namespace Bagle.Core;

public sealed record Installation(int Version, string Target, string Mode, string? Agent = null)
{
    public static Installation Load(string path)
    {
        using var file = File.OpenRead(path);
        return JsonSerializer.Deserialize(file, ConfigurationJson.Default.Installation) ?? throw new JsonException();
    }

    public string? Validate()
    {
        if (Version != 1) return "Unsupported configuration version.";
        if (Mode == "offline") return Agent is null ? null : "Offline mode does not load an agent.";
        if (Mode != "docker-local") return "Unknown mode. Choose offline or docker-local.";
        if (string.IsNullOrWhiteSpace(Agent) || Path.IsPathRooted(Agent)) return "Provide a relative agent YAML file path.";
        return null;
    }
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    AllowDuplicateProperties = false, RespectRequiredConstructorParameters = true, RespectNullableAnnotations = true)]
[JsonSerializable(typeof(Installation))]
internal partial class ConfigurationJson : JsonSerializerContext;
