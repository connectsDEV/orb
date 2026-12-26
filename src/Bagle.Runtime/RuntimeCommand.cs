using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using Bagle.Sdk;

namespace Bagle.Runtime;

public static class RuntimeCommand
{
    private const string RulesProfile = "Rules player | in-process | network=none | credentials=none | tools=none | fallback=none";

    public static int Run(string[] args, TextWriter output, TextWriter error)
    {
        switch (args)
        {
            case ["self-check"]:
                return SelfCheck(output, error);
            case ["profile"] or ["profile", "rules"]:
                output.WriteLine(RulesProfile);
                return 0;
            case ["profile", var mode, var model, var url] when mode is "dmr" or "endpoint":
                try
                {
                    var endpoint = new Uri(url, UriKind.Absolute);
                    var profile = mode == "dmr" ? DockerAgentProfile.Dmr(model, endpoint) :
                        DockerAgentProfile.CompatibleEndpoint(model, endpoint);
                    output.WriteLine($"# Docker Agent {DockerAgentProfile.Version}; configuration preview only, not an availability check.");
                    output.WriteLine("# One fresh stdio process per decision; no tools, dialogue, ambient credentials or model fallback.");
                    output.Write(profile.RenderYaml());
                    return 0;
                }
                catch (Exception ex) when (ex is UriFormatException or ArgumentException)
                {
                    error.WriteLine("Invalid runtime profile. Use a concrete model and approved /v1 endpoint without embedded credentials.");
                    return 2;
                }
            default:
                error.WriteLine("Usage: bagle runtime self-check | profile [rules | dmr MODEL URL | endpoint MODEL URL]");
                return 2;
        }
    }

    private static int SelfCheck(TextWriter output, TextWriter error)
    {
        const int budgetMs = 250;
        var game = new TimingHarness();
        var authority = new SeatAuthority(game);
        var leases = new[] { Bind("AI-1", false), Bind("AI-2", true), Bind("AI-3", false) };
        SeatLease Bind(string label, bool preferLast) => authority.Bind(label, runtime: new RulesRuntime(preferLast)).Lease!;

        // Measure the runtime and public seat contract, not process startup or output formatting.
        using var process = Process.GetCurrentProcess();
        var cpuStart = process.TotalProcessorTime;
        var start = Stopwatch.GetTimestamp();
        game.Deadline = DateTimeOffset.UtcNow.AddMilliseconds(budgetMs);
        foreach (var lease in leases)
        {
            if (lease.ReadView() is not { Observations.Count: 1 } view || view.Observations[0] != lease.Seat.SeatId ||
                lease.RunDecisionAsync().GetAwaiter().GetResult() is not { Status: ActionStatus.Submitted, SubmissionId: Guid submission } ||
                authority.Acknowledge(new(submission, EffectOutcome.Confirmed))?.Status != ActionStatus.Confirmed)
            {
                error.WriteLine("Rules self-check failed: a labeled seat did not confirm a lawful choice before the synthetic deadline.");
                return 1;
            }
        }
        var elapsed = Stopwatch.GetElapsedTime(start);
        var cpu = process.TotalProcessorTime - cpuStart;
        authority.EndMatch();
        output.WriteLine(RulesProfile);
        output.WriteLine("Offline conformance: AI-1, AI-2, AI-3 each received only its view and obtained a synthetic confirmation; not a live match or a model trial.");
        output.WriteLine(FormattableString.Invariant($"Three seats: {elapsed.TotalMilliseconds:F3} ms wall, {cpu.TotalMilliseconds:F3} ms process CPU, {budgetMs} ms synthetic deadline."));
        output.WriteLine(string.Create(CultureInfo.InvariantCulture,
            $"Host: {RuntimeInformation.OSDescription}, {RuntimeInformation.ProcessArchitecture}, {Environment.ProcessorCount} logical processors available; {process.WorkingSet64 / 1048576.0:F1} MiB process working set."));
        return 0;
    }

    private sealed class TimingHarness : IGameHarness
    {
        public int ContractVersion => GameHarnessContract.Version;
        public DateTimeOffset Deadline { get; set; }

        public SeatSnapshot ReadSeat(SeatAddress seat) => new(seat, 1, "synthetic phase", "player",
            SeatLifeState.Living, Deadline, [],
            [new("AI-1", new(SeatId: "AI-1")), new("AI-2", new(SeatId: "AI-2")), new("AI-3", new(SeatId: "AI-3"))],
            [], [new(new(seat.SeatId + ":wait", "Wait"), new()), new(new(seat.SeatId + ":move", "Move"), new())]);

        public bool TrySubmit(GameActionSubmission submission) => DateTimeOffset.UtcNow < Deadline &&
            submission.ChoiceId == submission.Seat.SeatId + (submission.Seat.SeatId == "AI-2" ? ":move" : ":wait");
    }
}
