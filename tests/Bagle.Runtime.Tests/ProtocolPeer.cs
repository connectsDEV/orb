using System.Text.Json;

namespace Bagle.Runtime.Tests;

// Controlled subprocess used only by tests. Its wire contract is the Docker Agent v1.153.0
// pkg/mcp/server.go ToolInput/ToolOutput over MCP 2025-06-18, not an inference substitute.
internal static class ProtocolPeer
{
    public static int Main(string[] args)
    {
        if (args is not ["serve", "mcp", var file, "--agent", "seat", "--tool-name", "decide_seat",
            "--working-dir", var cwd, "--config-dir", var config, "--data-dir", var data] ||
            cwd != config || cwd != data || cwd != Directory.GetCurrentDirectory() ||
            !File.Exists(file) || Environment.GetEnvironmentVariable("TELEMETRY_ENABLED") != "false" ||
            Environment.GetEnvironmentVariable("DOCKER_AGENT_AUTO_UPDATE") != "false" ||
            new[] { "HOME", "USERPROFILE", "APPDATA", "DOCKER_CONFIG" }.Any(name => Environment.GetEnvironmentVariable(name) != cwd) ||
            new[] { "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DOCKER_HOST", "HTTPS_PROXY", "PATH" }
                .Any(name => Environment.GetEnvironmentVariable(name) is not null))
            return 1;
        var yaml = File.ReadAllText(file);
        var token = Environment.GetEnvironmentVariable("BAGLE_ENDPOINT_TOKEN");
        if (yaml.Contains("peer-token", StringComparison.Ordinal) ||
            (yaml.Contains("owner_endpoint", StringComparison.Ordinal) ? token != "peer-token" : token is not null))
            return 1;

        using var init = Receive();
        if (!IsRequest(init, 1, "initialize") ||
            !init.RootElement.GetProperty("params").GetProperty("protocolVersion").ValueEquals("2025-06-18")) return 1;
        Send("""
            {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","serverInfo":{"name":"docker agent","version":"v1.153.0"},"capabilities":{"tools":{}}}}
            """);
        using var ready = Receive();
        if (ready.RootElement.TryGetProperty("id", out _) || !ready.RootElement.GetProperty("method").ValueEquals("notifications/initialized")) return 1;
        using var list = Receive();
        if (!IsRequest(list, 2, "tools/list")) return 1;
        if (yaml.Contains("extra-tool", StringComparison.Ordinal))
        {
            Send("""
                {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"decide_seat"},{"name":"shell"}]}}
                """);
            return 1;
        }
        Send("""
            {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"decide_seat","inputSchema":{"type":"object","properties":{"message":{"type":"string"}},"required":["message"]}}]}}
            """);
        using var call = Receive();
        if (!IsRequest(call, 3, "tools/call")) return 1;
        var parameters = call.RootElement.GetProperty("params");
        if (!parameters.GetProperty("name").ValueEquals("decide_seat")) return 1;
        using var message = JsonDocument.Parse(parameters.GetProperty("arguments").GetProperty("message").GetString()!);
        var view = message.RootElement;
        if (view.EnumerateObject().Count() != 6 || view.GetProperty("observations").GetArrayLength() != 1 ||
            !view.GetProperty("observations")[0].ValueEquals("visible-" + view.GetProperty("role").GetString()) ||
            view.GetProperty("choices").GetArrayLength() != 2 || !view.GetProperty("choices")[1].ValueEquals("Move")) return 1;
        var phase = view.GetProperty("phase").GetString();
        var dialogue = view.GetProperty("dialogue");
        if (phase == "external-dialogue" ? dialogue.GetArrayLength() != 1 ||
            !dialogue[0].GetProperty("text").ValueEquals("visible talk") : dialogue.GetArrayLength() != 0) return 1;

        switch (phase)
        {
            case "hang":
                Thread.Sleep(Timeout.Infinite);
                break;
            case "unavailable":
                return 1;
            case "callback":
                Send("""
                    {"jsonrpc":"2.0","id":4,"method":"sampling/createMessage","params":{}}
                    """);
                break;
            case "oversized":
                Send(new string(' ', 33 * 1024));
                break;
            case "illegal":
                Send("""
                    {"jsonrpc":"2.0","id":3,"result":{"structuredContent":{"response":"2"}}}
                    """);
                break;
            case "model-error":
                Send("""
                    {"jsonrpc":"2.0","id":3,"result":{"isError":true,"structuredContent":{"response":"1"}}}
                    """);
                break;
            default:
                Send("""
                    {"jsonrpc":"2.0","id":3,"result":{"structuredContent":{"response":"1"},"content":[{"type":"text","text":"{\"response\":\"1\"}"}]}}
                    """);
                break;
        }
        return 0;
    }

    private static JsonDocument Receive() => JsonDocument.Parse(Console.ReadLine() ?? throw new EndOfStreamException());
    private static void Send(string text) => Console.WriteLine(text);
    private static bool IsRequest(JsonDocument document, int id, string method) =>
        document.RootElement.GetProperty("jsonrpc").ValueEquals("2.0") &&
        document.RootElement.GetProperty("id").GetInt32() == id && document.RootElement.GetProperty("method").ValueEquals(method);
}
