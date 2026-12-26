using System.Text;
using System.Text.Json;
using Bagle.Evidence;

namespace Bagle.Evidence.Tests;

public sealed class EvidenceCodecTests
{
    [Fact]
    public void SyntheticSampleRoundTripsDeterministicallyWithoutLosingLargeIntegers()
    {
        using var input = File.OpenRead(Path.Combine(AppContext.BaseDirectory, "synthetic.json"));
        var run = EvidenceCodec.Read(input);
        Assert.Equal("synthetic", run.Manifest.Mode);
        Assert.Equal("synthetic", run.Ledger.Origin);
        Assert.Equal("synthetic", run.Gateway.Origin);
        Assert.Equal("synthetic", run.Operator.Origin);
        Assert.Equal(ulong.MaxValue, run.Operator.Routes[1].RouteId);
        Assert.Equal(Int128.MaxValue, run.Operator.Credits[1].AmountStroops);
        Assert.Equal("000000000000000000000000000000a1", run.Operator.Actions[0].ActionId);

        using var first = new MemoryStream();
        EvidenceCodec.Write(first, run);
        first.Position = 0;
        using var second = new MemoryStream();
        var roundTripped = EvidenceCodec.Read(first);
        Assert.Equal(ulong.MaxValue, roundTripped.Operator.Routes[1].RouteId);
        Assert.Equal(Int128.MaxValue, roundTripped.Operator.Credits[1].AmountStroops);
        EvidenceCodec.Write(second, roundTripped);
        Assert.Equal(first.ToArray(), second.ToArray());
    }

    [Theory]
    [InlineData("\"schemaVersion\": 1", "\"schemaVersion\": 2")]
    [InlineData("\"schemaVersion\": 1", "\"schemaVersion\": 1, \"schemaVersion\": 1")]
    [InlineData("\"schemaVersion\": 1", "\"schemaVersion\": 1, \"prompt\": \"private dialogue\"")]
    [InlineData("\"totals\": {", "\"totals\": { \"voteTarget\": \"private\",")]
    [InlineData("\"promptTokens\": \"22\",", "")]
    [InlineData("\"promptTokens\": \"22\"", "\"promptTokens\": 22")]
    [InlineData("\"promptTokens\": \"22\"", "\"promptTokens\": \"022\"")]
    [InlineData("18446744073709551615", "18446744073709551616")]
    [InlineData("170141183460469231731687303715884105727", "170141183460469231731687303715884105728")]
    [InlineData("\"keyXdr\": \"AAAAAA==\"", "\"keyXdr\": \"AAAAAB==\"")]
    [InlineData("\"eventId\": \"100-1\"", "\"eventId\": \"100-0\"")]
    [InlineData("100-1", "100--1")]
    [InlineData("100-1", "100-1-2")]
    [InlineData("2026-12-27T00:00:00+00:00", "2026-12-27T00:00:00")]
    [InlineData("\"mode\": \"synthetic\"", "\"mode\": \"recorded\"")]
    [InlineData("\"actionId\": \"000000000000000000000000000000a1\"", "\"actionId\": \"player-alice\"")]
    [InlineData("\"scope\": \"operation\"", "\"scope\": \"transaction\"")]
    public void InvalidEvidenceIsNotSilentlyAccepted(string oldValue, string newValue)
    {
        string sample = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "synthetic.json"));
        Assert.Contains(oldValue, sample);
        using var input = new MemoryStream(Encoding.UTF8.GetBytes(sample.Replace(oldValue, newValue, StringComparison.Ordinal)));
        Assert.Throws<JsonException>(() => EvidenceCodec.Read(input));
    }

    [Fact]
    public void DuplicateAttemptIdentityCannotBeWritten()
    {
        var run = ReadSample();
        var duplicate = run with { Operator = run.Operator with { Attempts = [run.Operator.Attempts[0], run.Operator.Attempts[0]] } };
        using var output = new MemoryStream();
        Assert.Throws<JsonException>(() => EvidenceCodec.Write(output, duplicate));
        Assert.Empty(output.ToArray());
    }

    [Fact]
    public void RecordedProvenanceDoesNotTurnAnOutstandingRefundIntoAConfirmedReturn()
    {
        var run = ReadSample();
        var accounting = run.Operator.Accounting;
        // Exercise the recorded wire contract in memory only; these XDR bytes are not a ledger proof.
        var recorded = run with
        {
            Manifest = run.Manifest with { Mode = "recorded", CaptureSource = "stellar-rpc" },
            Ledger = run.Ledger with { Origin = "ledger-capture" },
            Gateway = run.Gateway with { Origin = "gateway-report" },
            Operator = run.Operator with
            {
                Origin = "operator-assertion",
                Accounting = accounting with
                {
                    Movements = [accounting.Movements[0], accounting.Movements[1]],
                    ResidualStroops = 63,
                    RefundStatus = "pending"
                }
            }
        };
        using var output = new MemoryStream();
        EvidenceCodec.Write(output, recorded);
        output.Position = 0;
        var actual = EvidenceCodec.Read(output);
        Assert.Equal("recorded", actual.Manifest.Mode);
        Assert.Equal("ledger-capture", actual.Ledger.Origin);
        Assert.Equal("gateway-report", actual.Gateway.Origin);
        Assert.Equal("operator-assertion", actual.Operator.Origin);
        Assert.Equal("pending", actual.Operator.Accounting.RefundStatus);
        Assert.Equal((Int128)63, actual.Operator.Accounting.ResidualStroops);
    }

    [Fact]
    public void AcceptedActionNeedsTheReceiptForItsOwnDecision()
    {
        var run = ReadSample();
        var different = new Decision("000000000000000000000000000000d2", run.Operator.Decisions[0].SeatId);
        var broken = run with
        {
            Operator = run.Operator with
            {
                Decisions = [..run.Operator.Decisions, different],
                Actions = [run.Operator.Actions[0] with { DecisionId = different.DecisionId }]
            }
        };
        using var output = new MemoryStream();
        Assert.Throws<JsonException>(() => EvidenceCodec.Write(output, broken));
    }

    private static RunEvidence ReadSample()
    {
        using var input = File.OpenRead(Path.Combine(AppContext.BaseDirectory, "synthetic.json"));
        return EvidenceCodec.Read(input);
    }
}
