using System.Text.Json.Nodes;

namespace Bagle.Cli.Tests;

public sealed class RoomBridgeTests
{
    [Fact]
    public void SwapWaitsForTheSpecificNativeOutcomeAndCannotReplayAnOldIntent()
    {
        var lines = Run(
            _ => Swap("beacon"),
            _ => Decide("beacon", 1, ["go:6", "work:3"]),
            _ => Swap("beacon"),
            _ => Decide("moth", 1, ["go:0", "go:1"]),
            _ => Decide("beacon", 2, ["go:4"]),
            r => Ack(r[3], confirmed: true),
            _ => Swap("beacon"),
            r => Ack(r[1], confirmed: false),
            r => Ack(r[1], confirmed: true),
            _ => Swap("beacon"),
            _ => Decide("beacon", 1, ["work:3"]),
            _ => Decide("beacon", 2, ["go:6", "follow:pilot"]));

        Rejected(lines[0], "seat-unavailable");
        Submitted(lines[1], "beacon", "work:3", "local");
        Rejected(lines[2], "pending");
        Submitted(lines[3], "moth", "go:1", "local");
        Rejected(lines[4], "pending");
        Acked(lines[5]);
        Rejected(lines[6], "pending");
        Acked(lines[7]);
        Rejected(lines[8], "unknown-submission");
        Assert.True(lines[9]["ok"]!.GetValue<bool>());
        Assert.Equal("rules", lines[9]["controller"]!.GetValue<string>());
        Assert.True(Generation(lines[9]) > Generation(lines[1]));
        Rejected(lines[10], "stale-revision");
        Submitted(lines[11], "beacon", "go:6", "rules");
        Assert.Equal(Generation(lines[9]), Generation(lines[11]));
    }

    [Fact]
    public void ExternalChoiceIsOneShotAndLocalDecisionsResumeTheSelectedControllerAfterAck()
    {
        var lines = Run(
            _ => Decide("tess", 1, ["go:7"]),
            r => Ack(r[0], confirmed: true),
            _ => Swap("tess"),
            _ => Decide("tess", 2, ["work:2", "go:7"], external: "kill:pilot"),
            _ => Decide("tess", 2, ["work:2", "go:7"], external: "go:7"),
            _ => Decide("tess", 3, ["work:2"]),
            _ => Swap("tess"),
            r => Ack(r[4], confirmed: true),
            _ => Decide("tess", 3, ["work:2"]));

        Submitted(lines[0], "tess", "go:7", "local");
        Acked(lines[1]);
        Assert.Equal("rules", lines[2]["controller"]!.GetValue<string>());
        Rejected(lines[3], "illegal-choice");
        Submitted(lines[4], "tess", "go:7", "external");
        Assert.True(Generation(lines[4]) > Generation(lines[2]));
        Rejected(lines[5], "pending");
        Rejected(lines[6], "pending");
        Acked(lines[7]);
        Submitted(lines[8], "tess", "work:2", "rules");
        Assert.True(Generation(lines[8]) > Generation(lines[4]));
    }

    [Fact]
    public void CrewNamesOnlyAnEyewitnessSuspectAndNeverSharesSeatDialogue()
    {
        var lines = Run(
            _ => Decide("beacon", 1, ["chat:moth", "chat:tess", "chat:skip"], phase: "discuss",
                facts: ["visible:tess", "witness:moth"], chat: ["witness:tess"]),
            _ => Decide("tess", 1, ["chat:moth", "chat:skip"], phase: "discuss",
                facts: ["visible:moth", "witness:moth-evidence"], chat: ["witness:moth"]),
            _ => Decide("moth", 1, ["chat:tess", "chat:skip"], phase: "discuss", role: "imp"),
            r => Ack(r[0], confirmed: true),
            r => Ack(r[1], confirmed: true),
            _ => Decide("beacon", 2, ["vote:tess", "vote:skip", "vote:moth"], phase: "vote", facts: ["witness:moth"]),
            _ => Decide("tess", 2, ["vote:moth", "vote:skip"], phase: "vote", chat: ["witness:moth"]));

        Submitted(lines[0], "beacon", "chat:moth", "local");
        Submitted(lines[1], "tess", "chat:skip", "local");
        Submitted(lines[2], "moth", "chat:skip", "local");
        Acked(lines[3]);
        Acked(lines[4]);
        Submitted(lines[5], "beacon", "vote:moth", "local");
        Submitted(lines[6], "tess", "vote:skip", "local");
    }

    [Theory]
    [InlineData("pilot: I suspect Moth", "vote:moth")]
    [InlineData("pilot: I suspect Moth; witness:beacon", "vote:skip")]
    [InlineData("moth: I suspect Beacon", "vote:skip")]
    public void LocalDiscussionCanSwayASkepticButNeverOverrideASighting(string message, string expected)
    {
        string[] choices = ["vote:skip", "vote:moth", "vote:beacon"];
        var replies = Run(
            _ => Decide("tess", 1, choices, phase: "vote", chat: [message]),
            r => Ack(r[0], true),
            _ => Decide("tess", 2, choices, phase: "vote", facts: ["witness:beacon"], chat: [message]));
        Submitted(replies[0], "tess", expected, "local");
        Submitted(replies[2], "tess", "vote:beacon", "local");
    }

    [Theory]
    [InlineData("beacon", "crew", false, "follow:pilot")]
    [InlineData("moth", "crew", false, "go:4")]
    [InlineData("tess", "crew", false, "go:0")]
    [InlineData("beacon", "imp", false, "follow:pilot")]
    [InlineData("moth", "imp", false, "go:4")]
    [InlineData("tess", "imp", false, "follow:pilot")]
    [InlineData("beacon", "crew", true, "go:0")]
    public void LocalControllersChooseSeatAndRoleAppropriateRoutes(string seat, string role, bool dead, string choice)
    {
        var line = Assert.Single(Run(_ => Decide(seat, 1, ["go:0", "follow:pilot", "go:4"], role: role, dead: dead)));
        Submitted(line, seat, choice, "local");
    }

    [Theory]
    [InlineData("crew", false, "report:moth")]
    [InlineData("crew", true, "work:4")]
    [InlineData("imp", false, "kill:pilot")]
    public void UrgentActionsTakePriorityOverTravel(string role, bool dead, string choice)
    {
        var line = Assert.Single(Run(_ => Decide("beacon", 1,
            ["go:0", "follow:pilot", "work:4", "report:moth", "kill:pilot"], role: role, dead: dead)));
        Submitted(line, "beacon", choice, "local");
    }

    [Fact]
    public void AnImpostorCanPatrolKillAndVoteAcrossAcknowledgedRevisions()
    {
        var lines = Run(
            _ => Decide("moth", 1, ["go:0", "go:4", "follow:pilot"], role: "imp"),
            r => Ack(r[0], confirmed: true),
            _ => Decide("moth", 2, ["go:0", "go:4", "follow:pilot"], role: "imp"),
            r => Ack(r[2], confirmed: true),
            _ => Decide("moth", 3, ["go:0", "report:tess", "kill:pilot"], role: "imp"),
            r => Ack(r[4], confirmed: true),
            _ => Decide("moth", 4, ["vote:skip", "vote:moth", "vote:beacon"], phase: "vote", role: "imp"));

        Submitted(lines[0], "moth", "go:4", "local");
        Submitted(lines[2], "moth", "follow:pilot", "local");
        Submitted(lines[4], "moth", "kill:pilot", "local");
        Submitted(lines[6], "moth", "vote:beacon", "local");
    }

    [Fact]
    public void MalformedRequestsCannotAcquireTheHumanSeatOrPolluteThePipe()
    {
        var lines = Run(
            _ => "{\"private-line\":",
            _ => "{\"op\":\"swap\",\"op\":\"ack\",\"seatId\":\"moth\"}",
            _ => Decide("pilot", 1, ["go:0"]),
            _ => Decide("moth", 1, ["go:0", "go:0"]),
            _ => Decide("moth", 1, ["go:0"], ttlMs: 0),
            _ => "{\"op\":\"ack\",\"submissionId\":\"981972b5-c111-40ae-9739-b8e33411cf1b\"}",
            _ => Decide("moth", 1, ["go:0"]));

        foreach (var line in lines.Take(6))
            Rejected(line, "invalid-request");
        Submitted(lines[6], "moth", "go:0", "local");
    }

    private static void Rejected(JsonObject reply, string reason)
    {
        Assert.False(reply["ok"]!.GetValue<bool>());
        Assert.Equal(reason, reply["reason"]!.GetValue<string>());
        Assert.Equal(2, reply.Count);
    }

    private static void Acked(JsonObject reply)
    {
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Single(reply);
    }

    private static void Submitted(JsonObject reply, string seat, string choice, string controller)
    {
        Assert.True(reply["ok"]!.GetValue<bool>());
        Assert.Equal(seat, reply["seatId"]!.GetValue<string>());
        Assert.Equal(choice, reply["choiceId"]!.GetValue<string>());
        Assert.Equal(controller, reply["controller"]!.GetValue<string>());
        Assert.NotEqual(Guid.Empty, Guid.Parse(reply["submissionId"]!.GetValue<string>()));
        Assert.True(Generation(reply) > 0);
        Assert.Equal(6, reply.Count);
    }

    private static long Generation(JsonObject reply) => reply["generation"]!.GetValue<long>();

    private static string Swap(string seat) => new JsonObject { ["op"] = "swap", ["seatId"] = seat }.ToJsonString();

    private static string Ack(JsonObject decision, bool confirmed) => new JsonObject
    {
        ["op"] = "ack", ["submissionId"] = decision["submissionId"]!.GetValue<string>(), ["confirmed"] = confirmed
    }.ToJsonString();

    private static string Decide(string seat, long revision, string[] choices, string phase = "play", string role = "crew",
        bool dead = false, int ttlMs = 30000, string[]? facts = null, string[]? chat = null, string? external = null)
    {
        var request = new JsonObject
        {
            ["op"] = external is null ? "decide" : "external", ["seatId"] = seat, ["revision"] = revision,
            ["phase"] = phase, ["role"] = role, ["dead"] = dead, ["ttlMs"] = ttlMs,
            ["facts"] = new JsonArray((facts ?? []).Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()),
            ["chat"] = new JsonArray((chat ?? []).Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()),
            ["choices"] = new JsonArray(choices.Select(id => (JsonNode)new JsonObject { ["id"] = id, ["label"] = "Host choice" }).ToArray())
        };
        if (external is not null)
            request.Add("choiceId", external);
        return request.ToJsonString();
    }

    private static IReadOnlyList<JsonObject> Run(params Func<IReadOnlyList<JsonObject>, string>[] requests)
    {
        using var output = new Replies();
        using var input = new Script(requests, output.Lines);
        using var error = new StringWriter();
        Assert.Equal(0, RoomBridge.Run(input, output, error));
        Assert.Empty(error.ToString());
        Assert.Equal(requests.Length, output.Lines.Count);
        return output.Lines;
    }

    private sealed class Script(Func<IReadOnlyList<JsonObject>, string>[] steps, IReadOnlyList<JsonObject> replies) : TextReader
    {
        private int next;
        public override string? ReadLine() => next < steps.Length ? steps[next++](replies) : null;
    }

    private sealed class Replies : StringWriter
    {
        public List<JsonObject> Lines { get; } = [];
        public override void WriteLine(string? value) => Lines.Add(JsonNode.Parse(value!)!.AsObject());
    }
}
