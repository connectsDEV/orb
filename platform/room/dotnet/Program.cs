using System.Text.Json;

namespace Beacon.Conformance;

internal static class Program
{
    private static void Main(string[] args)
    {
        if (args.Length != 5)
            throw new ArgumentException("Usage: Beacon.Conformance checkpoint startMs projectId buildId roomId");
        using var fixture = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "beacon-v2.json")));
        var spec = fixture.RootElement;
        var endpoints = spec.GetProperty("endpoints");
        var rules = new Rules(spec.GetProperty("turnMs").GetInt32(), spec.GetProperty("maxTurns").GetInt32(),
            endpoints.GetProperty("L").GetInt32(), endpoints.GetProperty("R").GetInt32());
        var scope = new Scope(args[2], args[3], args[4]);
        using var bridge = new NativeBeacon(rules, scope, args[0], long.Parse(args[1], System.Globalization.CultureInfo.InvariantCulture),
            spec.GetProperty("initial").GetProperty("position").GetInt32());
        var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        while (Console.ReadLine() is { } line)
        {
            using var request = JsonDocument.Parse(line);
            var response = bridge.Invoke(request.RootElement);
            Console.WriteLine(JsonSerializer.Serialize(response, json));
        }
    }
}
