using System.Buffers;
using System.Text.Json;

namespace Bagle.Runtime;

internal sealed class McpStdio(Stream input, Stream output)
{
    private const string Protocol = "2025-06-18";
    private readonly byte[] buffer = new byte[32 * 1024];
    private int start;
    private int end;

    public async Task<string> DecideAsync(string message, CancellationToken token)
    {
        using (var reply = await RequestAsync(1, "initialize", json =>
        {
            json.WriteString("protocolVersion", Protocol);
            json.WriteStartObject("capabilities");
            json.WriteEndObject();
            json.WriteStartObject("clientInfo");
            json.WriteString("name", "bagle");
            json.WriteString("version", "1");
            json.WriteEndObject();
        }, token).ConfigureAwait(false))
        {
            var result = reply.RootElement.GetProperty("result");
            var server = result.GetProperty("serverInfo");
            var capabilities = result.GetProperty("capabilities");
            if (!result.GetProperty("protocolVersion").ValueEquals(Protocol) ||
                !server.GetProperty("name").ValueEquals("docker agent") ||
                server.GetProperty("version").GetString() is not (DockerAgentProfile.Version or "v" + DockerAgentProfile.Version) ||
                !capabilities.TryGetProperty("tools", out var tools) || tools.ValueKind != JsonValueKind.Object ||
                capabilities.EnumerateObject().Any(property => property.Name != "tools"))
                throw new InvalidDataException();
        }

        await SendAsync(null, "notifications/initialized", null, token).ConfigureAwait(false);
        using (var reply = await RequestAsync(2, "tools/list", null, token).ConfigureAwait(false))
        {
            var result = reply.RootElement.GetProperty("result");
            var tools = result.GetProperty("tools");
            if (result.TryGetProperty("nextCursor", out _) || tools.GetArrayLength() != 1 ||
                !tools[0].GetProperty("name").ValueEquals(DockerAgentProfile.ToolName))
                throw new InvalidDataException();
        }

        using var call = await RequestAsync(3, "tools/call", json =>
        {
            json.WriteString("name", DockerAgentProfile.ToolName);
            json.WriteStartObject("arguments");
            json.WriteString("message", message);
            json.WriteEndObject();
        }, token).ConfigureAwait(false);
        var answer = call.RootElement.GetProperty("result");
        if (answer.TryGetProperty("isError", out var error) && error.ValueKind != JsonValueKind.False)
            throw error.ValueKind == JsonValueKind.True
                ? new RuntimeDecisionException(RuntimeFailure.Unavailable)
                : new InvalidDataException();
        var structured = answer.GetProperty("structuredContent");
        if (structured.EnumerateObject().Count() != 1)
            throw new InvalidDataException();
        return structured.GetProperty("response").GetString() ?? throw new InvalidDataException();
    }

    private async Task<JsonDocument> RequestAsync(int id, string method, Action<Utf8JsonWriter>? parameters,
        CancellationToken token)
    {
        await SendAsync(id, method, parameters, token).ConfigureAwait(false);
        var frame = await ReadAsync(token).ConfigureAwait(false);
        try
        {
            var root = frame.RootElement;
            if (!root.GetProperty("jsonrpc").ValueEquals("2.0") || root.GetProperty("id").GetInt32() != id ||
                root.TryGetProperty("method", out _) || root.TryGetProperty("error", out _) ||
                root.GetProperty("result").ValueKind != JsonValueKind.Object)
                throw new InvalidDataException();
            return frame;
        }
        catch
        {
            frame.Dispose();
            throw;
        }
    }

    private async Task SendAsync(int? id, string method, Action<Utf8JsonWriter>? parameters, CancellationToken token)
    {
        var bytes = new ArrayBufferWriter<byte>();
        using (var json = new Utf8JsonWriter(bytes))
        {
            json.WriteStartObject();
            json.WriteString("jsonrpc", "2.0");
            if (id is int requestId) json.WriteNumber("id", requestId);
            json.WriteString("method", method);
            if (parameters is not null)
            {
                json.WriteStartObject("params");
                parameters(json);
                json.WriteEndObject();
            }
            json.WriteEndObject();
        }
        bytes.GetSpan(1)[0] = (byte)'\n';
        bytes.Advance(1);
        await input.WriteAsync(bytes.WrittenMemory, token).ConfigureAwait(false);
        await input.FlushAsync(token).ConfigureAwait(false);
    }

    private async Task<JsonDocument> ReadAsync(CancellationToken token)
    {
        var scanned = start;
        while (true)
        {
            var newline = Array.IndexOf(buffer, (byte)'\n', scanned, end - scanned);
            if (newline >= 0)
            {
                var frame = JsonDocument.Parse(buffer.AsMemory(start, newline - start), new()
                {
                    MaxDepth = 16,
                    AllowDuplicateProperties = false,
                });
                start = newline + 1;
                // The frame borrows this buffer until its caller disposes it, before the next read.
                return frame;
            }
            if (start > 0)
            {
                buffer.AsSpan(start, end - start).CopyTo(buffer);
                end -= start;
                start = 0;
            }
            if (end == buffer.Length) throw new InvalidDataException();
            scanned = end;
            var read = await output.ReadAsync(buffer.AsMemory(end), token).ConfigureAwait(false);
            if (read == 0) throw new EndOfStreamException();
            end += read;
        }
    }
}
