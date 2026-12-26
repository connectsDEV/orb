using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Bagle.Sdk;

namespace Bagle.Runtime;

public enum RuntimeFailure { ExecutableMismatch, Unavailable, InvalidReply, TimedOut, ViewTooLarge }

/// <summary>A non-action with a safe diagnostic. No raw provider response, path, or seat data.</summary>
public sealed class RuntimeDecisionException(RuntimeFailure failure) : Exception($"Seat idle: {failure}.")
{
    public RuntimeFailure Failure { get; } = failure;
}

/// <summary>
/// One fresh process per decision, no tools, memory, shell, fallback or inherited credentials.
/// Use only an owner-installed, read-only standalone Docker Agent and restrict its OS egress to
/// the profile endpoint. This adapter is not an OS sandbox or an inference cancellation guarantee.
/// </summary>
public sealed class DockerAgentRuntime : IAgentRuntime
{
    private readonly DockerAgentProfile profile;
    private readonly string executable;
    private readonly byte[] digest;
    private readonly TimeSpan decisionTimeout;
    private readonly string? endpointToken;
    private readonly string yaml;

    public DockerAgentRuntime(DockerAgentProfile profile, string executable, string sha256,
        TimeSpan decisionTimeout, string? endpointToken = null)
    {
        if (!Path.IsPathFullyQualified(executable) || executable.StartsWith("//", StringComparison.Ordinal) ||
            executable.StartsWith(@"\\", StringComparison.Ordinal) ||
            (OperatingSystem.IsWindows() && !Path.GetExtension(executable).Equals(".exe", StringComparison.OrdinalIgnoreCase)))
            throw new ArgumentException("Select a local absolute path to the approved standalone executable.", nameof(executable));
        if (sha256.Length != 64 || !sha256.All(Uri.IsHexDigit))
            throw new ArgumentException("An approved executable SHA-256 is required.", nameof(sha256));
        if (decisionTimeout <= TimeSpan.Zero || decisionTimeout > TimeSpan.FromMinutes(2))
            throw new ArgumentOutOfRangeException(nameof(decisionTimeout));
        if (profile.IsDmr ? endpointToken is not null : !ValidToken(endpointToken))
            throw new ArgumentException("Only the compatible endpoint may receive a separately supplied bearer token.", nameof(endpointToken));

        this.profile = profile;
        this.executable = Path.GetFullPath(executable);
        digest = Convert.FromHexString(sha256);
        this.decisionTimeout = decisionTimeout;
        this.endpointToken = endpointToken;
        yaml = profile.RenderYaml();
    }

    public async ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var remaining = view.Deadline - DateTimeOffset.UtcNow;
        if (remaining <= TimeSpan.Zero || view.LegalActions.Count == 0) return null;
        using var time = new CancellationTokenSource(remaining < decisionTimeout ? remaining : decisionTimeout);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(time.Token, cancellationToken);
        var token = deadline.Token;
        var message = Project(view);
        DirectoryInfo? directory = null;
        try
        {
            // Keep the handle open while launching; on Windows this also denies writes and renames.
            await using var file = File.OpenRead(executable);
            if (!(await SHA256.HashDataAsync(file, token).ConfigureAwait(false)).AsSpan().SequenceEqual(digest))
                throw new RuntimeDecisionException(RuntimeFailure.ExecutableMismatch);
            if (OperatingSystem.IsWindows() && (File.GetAttributes(executable) & FileAttributes.ReparsePoint) != 0)
                throw new RuntimeDecisionException(RuntimeFailure.ExecutableMismatch);
            directory = Directory.CreateTempSubdirectory("bagle-seat-");
            var agentFile = Path.Combine(directory.FullName, "agent.yaml");
            await File.WriteAllTextAsync(agentFile, yaml, token).ConfigureAwait(false);
            var response = await ExchangeAsync(directory.FullName, agentFile, message, token).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            if (time.IsCancellationRequested || DateTimeOffset.UtcNow >= view.Deadline)
                throw new RuntimeDecisionException(RuntimeFailure.TimedOut);
            if (!TryReadChoice(response, view.LegalActions.Count, out var selected))
                throw new RuntimeDecisionException(RuntimeFailure.InvalidReply);
            return new(view.Seat, view.Generation, view.Revision, Guid.NewGuid(), view.LegalActions[selected].ChoiceId);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            throw new RuntimeDecisionException(RuntimeFailure.TimedOut);
        }
        catch (Exception ex) when (ex is InvalidDataException or JsonException or KeyNotFoundException or InvalidOperationException or FormatException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            throw new RuntimeDecisionException(time.IsCancellationRequested ? RuntimeFailure.TimedOut : RuntimeFailure.InvalidReply);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or Win32Exception)
        {
            cancellationToken.ThrowIfCancellationRequested();
            throw new RuntimeDecisionException(time.IsCancellationRequested ? RuntimeFailure.TimedOut : RuntimeFailure.Unavailable);
        }
        finally
        {
            if (directory is not null)
            {
                try { directory.Delete(recursive: true); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    private async Task<string> ExchangeAsync(string workspace, string agentFile, string message, CancellationToken token)
    {
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = workspace,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var arg in new[] { "serve", "mcp", agentFile, "--agent", "seat", "--tool-name", DockerAgentProfile.ToolName,
            "--working-dir", workspace, "--config-dir", workspace, "--data-dir", workspace })
            start.ArgumentList.Add(arg);
        start.Environment.Clear();
        foreach (var key in new[] { "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
            "XDG_STATE_HOME", "XDG_CACHE_HOME", "DOCKER_CONFIG", "TEMP", "TMP", "TMPDIR" })
            start.Environment[key] = workspace;
        if (OperatingSystem.IsWindows()) start.Environment["SystemRoot"] = Path.GetDirectoryName(Environment.SystemDirectory);
        start.Environment["TELEMETRY_ENABLED"] = "false";
        start.Environment["DOCKER_AGENT_AUTO_UPDATE"] = "false";
        if (endpointToken is not null) start.Environment[DockerAgentProfile.CredentialVariable] = endpointToken;
        token.ThrowIfCancellationRequested();
        using var process = Process.Start(start) ?? throw new IOException();
        using var drain = new CancellationTokenSource();
        var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null, drain.Token);
        try
        {
            var mcp = new McpStdio(process.StandardInput.BaseStream, process.StandardOutput.BaseStream);
            var decision = mcp.DecideAsync(message, token);
            try { return await decision.WaitAsync(token).ConfigureAwait(false); }
            catch (OperationCanceledException)
            {
                _ = ObserveExchangeAsync(decision);
                throw;
            }
        }
        finally
        {
            // Do not await agent cooperation, an MCP cancel ACK, or stderr EOF.
            try
            {
                if (!process.HasExited) process.Kill(entireProcessTree: true);
            }
            catch (InvalidOperationException) when (process.HasExited) { }
            finally
            {
                drain.Cancel();
                _ = ObserveDrainAsync(stderr);
                using var cleanup = new CancellationTokenSource(TimeSpan.FromMilliseconds(250));
                try { await process.WaitForExitAsync(cleanup.Token).ConfigureAwait(false); }
                catch (OperationCanceledException) { }
            }
        }
    }

    private string Project(SeatView view)
    {
        // Reject oversized contexts before serializing; don't silently remove legal choices.
        const int maxCharacters = 4096;
        var remaining = maxCharacters;
        void Charge(string text)
        {
            remaining -= text.Length + 4;
            if (remaining < 0) throw new RuntimeDecisionException(RuntimeFailure.ViewTooLarge);
        }
        Charge(view.Phase);
        Charge(view.Role);
        foreach (var item in view.Observations) Charge(item);
        // A compatible gateway can forward even a loopback request to a remote provider.
        bool maySend = view.DialoguePermission == DialoguePermission.External ||
            (view.DialoguePermission == DialoguePermission.Local && profile.IsDmr);
        IReadOnlyList<DialogueLine> dialogue = profile.AllowDialogue && maySend ? view.Dialogue : [];
        foreach (var line in dialogue)
        {
            Charge(line.Channel);
            Charge(line.Text);
        }
        var choices = new string[view.LegalActions.Count <= 64 ? view.LegalActions.Count :
            throw new RuntimeDecisionException(RuntimeFailure.ViewTooLarge)];
        for (var i = 0; i < choices.Length; i++)
        {
            choices[i] = view.LegalActions[i].Description;
            Charge(choices[i]);
        }
        return JsonSerializer.Serialize(new Prompt(view.Phase, view.Role, view.LifeState == SeatLifeState.Living,
            view.Observations, dialogue, choices), RuntimeJson.Default.Prompt);
    }

    private static bool TryReadChoice(string response, int count, out int selected)
    {
        var value = response.AsSpan().Trim();
        selected = -1;
        return value.Length is 1 or 2 && (value.Length == 1 || value[0] != '0') &&
            int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out selected) &&
            selected >= 0 && selected < count;
    }

    private static bool ValidToken(string? token) => token is { Length: > 0 and <= 4096 } &&
        token.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '.' or '_' or '~' or '+' or '/' or '=');

    private static async Task ObserveDrainAsync(Task stderr)
    {
        try { await stderr.ConfigureAwait(false); }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException) { }
    }
    private static async Task ObserveExchangeAsync(Task decision)
    {
        try { await decision.ConfigureAwait(false); }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or ObjectDisposedException or
            InvalidDataException or JsonException or KeyNotFoundException or InvalidOperationException or FormatException) { }
    }
}

internal sealed record Prompt(string Phase, string Role, bool Living, IReadOnlyList<string> Observations,
    IReadOnlyList<DialogueLine> Dialogue, string[] Choices);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase)]
[JsonSerializable(typeof(Prompt))]
internal sealed partial class RuntimeJson : JsonSerializerContext;
