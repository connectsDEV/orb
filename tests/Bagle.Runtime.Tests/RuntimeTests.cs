using System.Security.Cryptography;
using Bagle.Sdk;

namespace Bagle.Runtime.Tests;

public sealed class RuntimeTests
{
    private static readonly Uri LocalRunner = new("http://127.0.0.1:12434/engines/v1/");
    private static readonly string Peer = Path.Combine(AppContext.BaseDirectory,
        "Bagle.Runtime.Tests" + (OperatingSystem.IsWindows() ? ".exe" : ""));

    [Fact]
    public async Task ThreeLabeledSeatsConfirmRulesChoicesAndCanSwapThroughTheSameHarness()
    {
        var game = new Harness();
        var authority = new SeatAuthority(game);
        var seats = new[] { "AI-1", "AI-2", "AI-3" };
        var previous = seats.Select(seat => authority.Bind(seat, runtime: new RulesRuntime()).Lease!).ToArray();
        game.Deadline = DateTimeOffset.UtcNow.AddMilliseconds(250);
        foreach (var lease in previous)
        {
            Assert.Equal(["visible-" + lease.Seat.SeatId], lease.ReadView()!.Observations);
            Confirm(authority, await lease.RunDecisionAsync());
            Assert.True(authority.Revoke(lease));
        }
        Assert.Equal(["wait", "wait", "wait"], game.Choices.Select(action => action.ChoiceId));

        var external = Start(DockerAgentProfile.Dmr("ai/test:1", LocalRunner));
        game.Revision++;
        game.Deadline = DateTimeOffset.UtcNow.AddSeconds(5);
        var current = seats.Select(seat => authority.Bind(seat, DialoguePermission.External, external).Lease!).ToArray();
        foreach (var (before, after) in previous.Zip(current))
        {
            Assert.Equal(before.Seat, after.Seat);
            Assert.NotEqual(before.Generation, after.Generation);
            Assert.Null(before.ReadView());
        }
        var results = await Task.WhenAll(current.Select(lease => lease.RunDecisionAsync().AsTask()));
        foreach (var result in results) Confirm(authority, result);
        Assert.Equal(3, game.Choices.Count(action => action.ChoiceId == "move"));
        Assert.Equal(3, game.Choices.Where(action => action.ChoiceId == "move").Select(action => action.Seat).Distinct().Count());
    }

    [Fact]
    public async Task OwnerEndpointOnlyReceivesExplicitCredentialAndConsentedDialogue()
    {
        var profile = DockerAgentProfile.CompatibleEndpoint("owner/model", new("https://models.example.invalid/v1/"), allowDialogue: true);
        var game = new Harness("external-dialogue");
        var authority = new SeatAuthority(game);
        var lease = authority.Bind("AI-1", DialoguePermission.External, Start(profile, token: "peer-token")).Lease!;
        Confirm(authority, await lease.RunDecisionAsync());
        Assert.Equal("move", Assert.Single(game.Choices).ChoiceId);
    }

    [Theory]
    [InlineData("https://models.example.invalid/v1/")]
    [InlineData("http://127.0.0.1:8080/v1/")]
    public async Task CompatibleGatewayNeverReceivesLocalOnlyTalk(string endpoint)
    {
        // The peer rejects any dialogue in the normal phase. A local lease sees both lines.
        var profile = DockerAgentProfile.CompatibleEndpoint("owner/model", new(endpoint), allowDialogue: true);
        var authority = new SeatAuthority(new Harness());
        var lease = authority.Bind("AI-1", DialoguePermission.Local, Start(profile, token: "peer-token")).Lease!;
        Assert.Contains(lease.ReadView()!.Dialogue, line => line.Text == "private talk");
        Confirm(authority, await lease.RunDecisionAsync());
    }

    [Theory]
    [InlineData("unavailable", "ai/test:1", RuntimeFailure.Unavailable)]
    [InlineData("illegal", "ai/test:1", RuntimeFailure.InvalidReply)]
    [InlineData("model-error", "ai/test:1", RuntimeFailure.Unavailable)]
    [InlineData("callback", "ai/test:1", RuntimeFailure.InvalidReply)]
    [InlineData("oversized", "ai/test:1", RuntimeFailure.InvalidReply)]
    [InlineData("normal", "ai/extra-tool:1", RuntimeFailure.InvalidReply)]
    public async Task FailedDecisionsNeverDispatchOrFallback(string phase, string model, RuntimeFailure expected)
    {
        var game = new Harness(phase);
        var authority = new SeatAuthority(game);
        var lease = authority.Bind("AI-1", runtime: Start(DockerAgentProfile.Dmr(model, LocalRunner))).Lease!;
        var failure = await Assert.ThrowsAsync<RuntimeDecisionException>(async () => await lease.RunDecisionAsync());
        Assert.Equal(expected, failure.Failure);
        Assert.Empty(game.Choices);
    }

    [Fact]
    public async Task HungPeerCannotHoldSeatPastTheDecisionBudgetOrRevocation()
    {
        var game = new Harness("hang");
        var authority = new SeatAuthority(game);
        var profile = DockerAgentProfile.Dmr("ai/test:1", LocalRunner);
        using var budget = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var lease = authority.Bind("AI-1", runtime: Start(profile, TimeSpan.FromMilliseconds(750))).Lease!;
        var failure = await Assert.ThrowsAsync<RuntimeDecisionException>(async () => await lease.RunDecisionAsync(budget.Token));
        Assert.Equal(RuntimeFailure.TimedOut, failure.Failure);
        authority.Revoke(lease);

        var replacement = authority.Bind("AI-1", runtime: Start(profile)).Lease!;
        var decision = replacement.RunDecisionAsync(budget.Token).AsTask();
        await Task.Delay(100, budget.Token);
        Assert.True(authority.Revoke(replacement));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await decision.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.Empty(game.Choices);
    }

    [Fact]
    public async Task AChangedExecutableDoesNotGetSeatData()
    {
        var runtime = new DockerAgentRuntime(DockerAgentProfile.Dmr("ai/test:1", LocalRunner), Peer,
            new string('0', 64), TimeSpan.FromSeconds(3));
        var authority = new SeatAuthority(new Harness());
        var lease = authority.Bind("AI-1", runtime: runtime).Lease!;
        var failure = await Assert.ThrowsAsync<RuntimeDecisionException>(async () => await lease.RunDecisionAsync());
        Assert.Equal(RuntimeFailure.ExecutableMismatch, failure.Failure);
    }

    [Fact]
    public void RejectsAmbientOrUnapprovedRuntimeSettings()
    {
        Assert.Throws<ArgumentException>(() => DockerAgentProfile.Dmr("ai/test:1", new("https://external.example/v1/")));
        Assert.Throws<ArgumentException>(() => DockerAgentProfile.Dmr("ai/test:latest", LocalRunner));
        Assert.Throws<ArgumentException>(() => DockerAgentProfile.Dmr("ai/test:1,other", LocalRunner));
        Assert.Throws<ArgumentException>(() => DockerAgentProfile.CompatibleEndpoint("owner/model", new("http://external.example/v1/")));
        Assert.Throws<ArgumentException>(() => DockerAgentProfile.CompatibleEndpoint("owner/model", new("https://u:p@example.invalid/v1/")));
        Assert.Throws<ArgumentException>(() => Start(DockerAgentProfile.Dmr("ai/test:1", LocalRunner), token: "peer-token"));
        Assert.Throws<ArgumentException>(() => Start(DockerAgentProfile.CompatibleEndpoint("owner/model", new("https://models.example.invalid/v1/"))));
    }

    [Fact]
    public void OfflineCommandRunsTheThreeSeatsAndReportsItsScope()
    {
        using var output = new StringWriter();
        using var error = new StringWriter();
        Assert.Equal(0, RuntimeCommand.Run(["self-check"], output, error));
        Assert.Contains("AI-1, AI-2, AI-3", output.ToString());
        Assert.Contains("not a live match or a model trial", output.ToString());
        Assert.Contains("250 ms synthetic deadline", output.ToString());
    }

    [Theory]
    [InlineData("dmr", "ai/qwen3:0.6B-F16", "http://127.0.0.1:12434/engines/v1/", "dmr.agent.yaml")]
    [InlineData("endpoint", "owner/model", "https://models.example.invalid/v1/", "compatible.agent.yaml")]
    public void ConfigPreviewIsTheReviewedConfiguration(string mode, string model, string url, string example)
    {
        using var output = new StringWriter();
        using var error = new StringWriter();
        Assert.Equal(0, RuntimeCommand.Run(["profile", mode, model, url], output, error));
        Assert.Equal(WithoutComments(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, example))),
            WithoutComments(output.ToString()));

        static string WithoutComments(string yaml) => string.Join('\n', yaml.ReplaceLineEndings("\n")
            .Split('\n').Where(line => !line.StartsWith('#'))).TrimEnd('\n');
    }

    private static DockerAgentRuntime Start(DockerAgentProfile profile, TimeSpan? timeout = null, string? token = null)
    {
        using var file = File.OpenRead(Peer);
        return new(profile, Peer, Convert.ToHexString(SHA256.HashData(file)), timeout ?? TimeSpan.FromSeconds(3), token);
    }

    private static void Confirm(SeatAuthority authority, ActionResult? result)
    {
        Assert.NotNull(result);
        Assert.Equal(ActionStatus.Submitted, result.Status);
        Assert.Equal(ActionStatus.Confirmed, authority.Acknowledge(new(result.SubmissionId!.Value, EffectOutcome.Confirmed))?.Status);
    }

    private sealed class Harness(string phase = "normal") : IGameHarness
    {
        public int ContractVersion => GameHarnessContract.Version;
        public DateTimeOffset Deadline { get; set; } = DateTimeOffset.UtcNow.AddSeconds(6);
        public long Revision { get; set; } = 1;
        public List<GameActionSubmission> Choices { get; } = [];

        public SeatSnapshot ReadSeat(SeatAddress seat) => new(seat, Revision, phase, seat.SeatId,
            SeatLifeState.Living, Deadline, ["table"],
            [new("visible-" + seat.SeatId, new(SeatId: seat.SeatId)), new("hidden", new(SeatId: "AI-other"))],
            [new("visible talk", "table", DialoguePermission.External, new()),
             new("private talk", "table", DialoguePermission.Local, new())],
            [new(new("wait", "Wait"), new()), new(new("move", "Move"), new())]);

        public bool TrySubmit(GameActionSubmission submission)
        {
            if (DateTimeOffset.UtcNow >= Deadline || submission.ChoiceId is not ("wait" or "move")) return false;
            Choices.Add(submission);
            return true;
        }
    }
}
