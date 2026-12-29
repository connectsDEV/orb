using System.Text.Json;
using Bagle.Sdk;

namespace Beacon.Conformance;

internal sealed record Rules(int TurnMs, int MaxTurns, int LeftEnd, int RightEnd);
internal sealed record Intent(Guid SubmissionId, string Choice);
internal sealed record Dispatch(GameActionSubmission Submission, Guid ControllerId);
internal sealed record GameOutcome(Guid SubmissionId, string Seat, int Turn, Guid ControllerId, string? Choice)
{
    public bool Applied => Choice is not null;
}

// The game owns its private cut. Only the trusted checkpoint and game harness read it.
internal sealed class GameCut
{
    public int Now { get; set; }
    public int Turn { get; set; } = 1;
    public int Position { get; set; }
    public string? Winner { get; set; }
    public List<Dispatch> Pending { get; init; } = [];
    public List<GameOutcome> Outcomes { get; init; } = [];
}

internal sealed class BeaconGame(Rules rules, GameCut state) : IGameHarness
{
    internal static readonly DateTimeOffset Start = DateTimeOffset.UnixEpoch;
    private static readonly IReadOnlyList<ScopedAction> Choices =
    [
        new(new("push", "Push toward your endpoint"), new()),
        new(new("hold", "Hold this turn"), new()),
    ];
    private readonly Dictionary<string, (SeatLease Lease, Guid ControllerId)> active = [];

    public int ContractVersion => GameHarnessContract.Version;
    public int Turn => state.Turn;
    public int Position => state.Position;
    public string? Winner => state.Winner;
    public int Now => state.Now;
    public int Deadline => checked(state.Turn * rules.TurnMs);
    public IEnumerable<Guid> AppliedIds => state.Outcomes.Where(o => o.Applied).Select(o => o.SubmissionId);

    public void Activate(SeatLease lease, Guid controllerId) => active.Add(lease.Seat.SeatId, (lease, controllerId));

    public void Fence(SeatLease lease) => active.Remove(lease.Seat.SeatId);

    public SeatSnapshot? ReadSeat(SeatAddress seat)
    {
        if (seat.SeatId is not ("L" or "R")) return null;
        var observations = new List<ScopedObservation>(2);
        // The public SeatAuthority filter is exercised: even if the classified set contains
        // both intents, the returned SeatView must contain only the current seat's intent.
        if (Winner is null)
        {
            foreach (var (side, binding) in active)
            {
                var outcome = Committed(side);
                Intent? intent = null;
                if (outcome is { Choice: { } choice } && outcome.ControllerId == binding.ControllerId)
                    intent = new(outcome.SubmissionId, choice);
                else if (state.Pending.Find(p => p.ControllerId == binding.ControllerId
                    && p.Submission.Revision == Turn) is { } pending)
                    intent = new(pending.Submission.SubmissionId, pending.Submission.ChoiceId);
                if (intent is not null)
                    observations.Add(new(JsonSerializer.Serialize(intent), new(SeatId: side, Role: side, Phase: "turn")));
            }
        }
        return new(seat, Turn, Winner is null ? "turn" : "finished", seat.SeatId, SeatLifeState.Living,
            Start.AddMilliseconds(Deadline), [], observations, [],
            Winner is null && Committed(seat.SeatId) is null ? Choices : []);
    }

    public bool TrySubmit(GameActionSubmission submission)
    {
        if (!CanCommit(submission) || state.Pending.Any(p => p.Submission.Seat == submission.Seat)) return false;
        state.Pending.Add(new(submission, active[submission.Seat.SeatId].ControllerId));
        return true;
    }

    private bool CanCommit(GameActionSubmission s) => Winner is null && s.Revision == Turn && Now < Deadline
        && s.Deadline == Start.AddMilliseconds(Deadline) && s.Phase == "turn" && s.LifeState == SeatLifeState.Living
        && s.ChoiceId is "push" or "hold" && Committed(s.Seat.SeatId) is null
        && active.TryGetValue(s.Seat.SeatId, out var binding)
        && binding.Lease.Seat == s.Seat && binding.Lease.Generation == s.Generation;

    public GameOutcome ResolveSubmission(Guid id)
    {
        if (state.Outcomes.Find(o => o.SubmissionId == id) is { } existing) return existing;
        var index = state.Pending.FindIndex(p => p.Submission.SubmissionId == id);
        if (index < 0) throw new InvalidOperationException("Submission not in the game journal.");
        var pending = state.Pending[index];
        var s = pending.Submission;
        var outcome = new GameOutcome(id, s.Seat.SeatId, checked((int)s.Revision), pending.ControllerId,
            CanCommit(s) ? s.ChoiceId : null);
        state.Pending.RemoveAt(index);
        state.Outcomes.Add(outcome);
        return outcome;
    }

    public GameOutcome? Lookup(Guid id) => state.Outcomes.Find(o => o.SubmissionId == id);

    public bool HasActed(string side) => Committed(side) is not null;

    private GameOutcome? Committed(string side) => state.Outcomes.Find(o => o.Applied && o.Turn == Turn && o.Seat == side);

    public void Advance(int to)
    {
        if (to < Now) throw new InvalidOperationException("The server clock cannot run backward.");
        while (Winner is null && to >= Deadline)
        {
            if (Committed("L")?.Choice == "push") state.Position--;
            if (Committed("R")?.Choice == "push") state.Position++;
            if (Position == rules.LeftEnd) state.Winner = "L";
            else if (Position == rules.RightEnd) state.Winner = "R";
            else if (Turn == rules.MaxTurns)
            {
                var midpoint = (rules.LeftEnd + rules.RightEnd) / 2;
                state.Winner = Position == midpoint ? "tie" : Position < midpoint ? "L" : "R";
            }
            else state.Turn++;
        }
        state.Now = to;
    }
}
