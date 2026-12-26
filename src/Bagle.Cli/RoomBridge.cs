using System.Text.Json;
using System.Text.Json.Serialization;
using Bagle.Sdk;

namespace Bagle.Cli;

public static class RoomBridge
{
    public static int Run(TextReader input, TextWriter output, TextWriter error)
    {
        var room = new Room();
        try
        {
            while (input.ReadLine() is { } line)
            {
                RoomReply reply;
                try
                {
                    var request = JsonSerializer.Deserialize(line, RoomJson.Default.RoomRequest);
                    reply = request is null ? Fail("invalid-request") : room.Handle(request);
                }
                catch (JsonException)
                {
                    reply = Fail("invalid-request");
                }
                output.WriteLine(JsonSerializer.Serialize(reply, RoomJson.Default.RoomReply));
                output.Flush();
            }
            return 0;
        }
        finally
        {
            // EOF revokes authority; it does not invent outcomes for outstanding effects.
            room.EndMatch();
        }
    }

    private static RoomReply Fail(string reason) => new(false, Reason: reason);

    private enum Controller { Local, Rules, External }

    private static string ControllerId(Controller controller) => controller switch
    {
        Controller.Local => "local",
        Controller.Rules => "rules",
        Controller.External => "external",
        _ => throw new ArgumentOutOfRangeException(nameof(controller))
    };

    private sealed class Room
    {
        private readonly PipeHarness harness = new();
        private readonly SeatAuthority authority;
        private readonly Dictionary<string, Seat> seats = new(StringComparer.Ordinal);

        public Room() => authority = new(harness);

        public void EndMatch() => authority.EndMatch();

        public RoomReply Handle(RoomRequest request) => request.Op switch
        {
            "decide" => Decide(request, false),
            "external" => Decide(request, true),
            "ack" => Acknowledge(request),
            "swap" => Swap(request.SeatId),
            _ => Fail("invalid-request")
        };

        private RoomReply Decide(RoomRequest request, bool external)
        {
            if (request.SeatId is not ("beacon" or "moth" or "tess") || request.Revision is not > 0
                || request.Phase is not ("intro" or "play" or "discuss" or "vote" or "eject" or "over")
                || request.Role is not ("crew" or "imp") || request.Dead is null || request.TtlMs is not > 0
                || request.Facts is null || request.Chat is null || request.Choices is not { Length: > 0 }
                || (!external && request.ChoiceId is not null))
                return Fail("invalid-request");

            var seatId = request.SeatId;
            seats.TryGetValue(seatId, out var seat);
            if (seat?.Pending == true)
                return Fail("pending");
            if (seat is not null && request.Revision.Value <= seat.Last.Revision)
                return Fail("stale-revision");

            var life = request.Dead.Value ? SeatLifeState.Ghost : SeatLifeState.Living;
            var deadline = TimeProvider.System.GetUtcNow().AddMilliseconds(request.TtlMs.Value);
            var visibility = new SeatVisibility(seatId, request.Role, request.Phase, life);
            var actions = new ScopedAction[request.Choices.Length];
            var ids = new HashSet<string>(StringComparer.Ordinal);
            for (var i = 0; i < actions.Length; i++)
            {
                if (request.Choices[i] is not { Id.Length: > 0, Label: not null } choice || !ids.Add(choice.Id))
                    return Fail("invalid-request");
                actions[i] = new(new(choice.Id, choice.Label), visibility);
            }
            if (external && (request.ChoiceId is null || !ids.Contains(request.ChoiceId)))
                return Fail("illegal-choice");

            var facts = new ScopedObservation[request.Facts.Length];
            for (var i = 0; i < facts.Length; i++)
            {
                if (request.Facts[i] is not { } fact)
                    return Fail("invalid-request");
                facts[i] = new(fact, visibility);
            }
            // Only the active public meeting is visible. Speech is not a sensor fact.
            var meeting = !request.Dead.Value && request.Phase is "discuss" or "vote" && !external;
            var dialogue = new ScopedDialogue[meeting ? request.Chat.Length : 0];
            for (var i = 0; i < dialogue.Length; i++)
            {
                if (request.Chat[i] is not { Length: > 0 and <= 90 } text) return Fail("invalid-request");
                dialogue[i] = new(text, "meeting", DialoguePermission.Local, visibility);
            }
            var snapshot = new SeatSnapshot(new(authority.MatchId, seatId), request.Revision.Value,
                request.Phase, request.Role, life, deadline, meeting ? ["meeting"] : [], facts, dialogue, actions);
            var bindingSnapshot = snapshot with
            {
                Deadline = DateTimeOffset.MinValue, Observations = [], Dialogue = [], Channels = [], LegalActions = []
            };
            if (seat is null)
                seats.Add(seatId, seat = new(bindingSnapshot));
            else
                seat.Last = bindingSnapshot;

            harness.Snapshot = snapshot;
            try
            {
                var desired = external ? Controller.External : seat.Preferred;
                if (seat.Lease is null || seat.Active != desired || external)
                {
                    if (!Replace(seat, desired))
                        return Fail("seat-unavailable");
                }

                var lease = seat.Lease!;
                ActionResult? result;
                if (external)
                {
                    var view = lease.ReadView()!;
                    result = lease.Propose(new(view.Seat, view.Generation, view.Revision, Guid.NewGuid(), request.ChoiceId!));
                }
                else
                {
                    result = lease.RunDecisionAsync().GetAwaiter().GetResult();
                }
                if (result is not { Status: ActionStatus.Submitted, SubmissionId: Guid submissionId }
                    || harness.Submission is not { } submission || submission.SubmissionId != submissionId)
                    return Fail(result is null ? "no-choice" : "not-submitted");

                seat.Pending = true;
                return new(true, SeatId: submission.Seat.SeatId, ChoiceId: submission.ChoiceId,
                    SubmissionId: submission.SubmissionId, Controller: ControllerId(desired), Generation: submission.Generation);
            }
            finally
            {
                harness.Snapshot = null;
                harness.Submission = null;
            }
        }

        private RoomReply Acknowledge(RoomRequest request)
        {
            if (request.SubmissionId is not Guid submissionId || request.Confirmed is not bool confirmed)
                return Fail("invalid-request");
            var outcome = confirmed ? EffectOutcome.Confirmed : EffectOutcome.Rejected;
            if (authority.Acknowledge(new(submissionId, outcome)) is not { } ack)
                return Fail("unknown-submission");
            seats[ack.Seat.SeatId].Pending = false;
            return new(true);
        }

        private RoomReply Swap(string? seatId)
        {
            if (seatId is null || !seats.TryGetValue(seatId, out var seat))
                return Fail("seat-unavailable");
            if (seat.Pending)
                return Fail("pending");

            // Bind against the already established seat address, without any expired intent data.
            harness.Snapshot = seat.Last;
            try
            {
                var replacement = seat.Preferred == Controller.Local ? Controller.Rules : Controller.Local;
                if (!Replace(seat, replacement))
                    return Fail("seat-unavailable");
                seat.Preferred = replacement;
                return new(true, Controller: ControllerId(replacement), Generation: seat.Lease!.Generation);
            }
            finally
            {
                harness.Snapshot = null;
            }
        }

        private bool Replace(Seat seat, Controller controller)
        {
            if (seat.Lease is { } previous)
            {
                if (!authority.Revoke(previous) || previous.ReadView() is not null)
                    return false;
                seat.Lease = null;
            }
            IAgentRuntime? runtime = controller switch
            {
                Controller.Local => new LocalRuntime(),
                Controller.Rules => new RoomRulesRuntime(),
                _ => null
            };
            seat.Lease = authority.Bind(seat.Last.Seat.SeatId,
                controller == Controller.External ? DialoguePermission.Disabled : DialoguePermission.Local, runtime).Lease;
            seat.Active = controller;
            return seat.Lease is not null;
        }

        private sealed class Seat(SeatSnapshot last)
        {
            public SeatSnapshot Last = last;
            public SeatLease? Lease;
            public Controller Active;
            public Controller Preferred;
            public bool Pending;
        }
    }

    private sealed class PipeHarness : IGameHarness
    {
        public int ContractVersion => GameHarnessContract.Version;
        public SeatSnapshot? Snapshot { get; set; }
        public GameActionSubmission? Submission { get; set; }

        public SeatSnapshot? ReadSeat(SeatAddress seat) => Snapshot?.Seat == seat ? Snapshot : null;

        public bool TrySubmit(GameActionSubmission submission)
        {
            if (Submission is not null || ReadSeat(submission.Seat) is not { } snapshot
                || submission.Revision != snapshot.Revision || submission.Phase != snapshot.Phase
                || submission.LifeState != snapshot.LifeState || submission.Deadline != snapshot.Deadline
                || TimeProvider.System.GetUtcNow() >= snapshot.Deadline)
                return false;
            foreach (var action in snapshot.LegalActions)
            {
                if (action.Action.ChoiceId != submission.ChoiceId)
                    continue;
                Submission = submission;
                return true;
            }
            return false;
        }
    }

    private abstract class RoomRuntime : IAgentRuntime
    {
        public ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var choice = Choose(view);
            return ValueTask.FromResult<ActionProposal?>(choice is null ? null :
                new(view.Seat, view.Generation, view.Revision, Guid.NewGuid(), choice));
        }

        protected abstract string? Choose(SeatView view);

        protected static string? First(SeatView view, string prefix)
        {
            foreach (var action in view.LegalActions)
                if (action.ChoiceId.StartsWith(prefix, StringComparison.Ordinal))
                    return action.ChoiceId;
            return null;
        }

        protected static string? Exact(SeatView view, string choiceId)
        {
            foreach (var action in view.LegalActions)
                if (action.ChoiceId == choiceId)
                    return action.ChoiceId;
            return null;
        }

        protected static string? Meeting(SeatView view, string prefix, bool bluff)
        {
            if (view.LifeState != SeatLifeState.Living)
                return null;
            var imp = view.Role == "imp";
            var skip = prefix + "skip";
            string? target = null;
            foreach (var action in view.LegalActions)
            {
                var id = action.ChoiceId;
                if (!id.StartsWith(prefix, StringComparison.Ordinal) || id == skip)
                    continue;
                var suspect = id.AsSpan(prefix.Length);
                if (suspect.SequenceEqual(view.Seat.SeatId))
                    continue;
                if (!imp)
                {
                    // A direct sighting overrides every unverified accusation.
                    foreach (var fact in view.Observations)
                        if (fact.StartsWith("witness:", StringComparison.Ordinal) && fact.AsSpan(8).SequenceEqual(suspect))
                            return id;
                }
                else if (bluff)
                {
                    target ??= id;
                }
            }
            // Tess weighs a pilot's explicit accusation. Other controllers require their
            // own sighting. Match a complete statement, not an embedded command or tag.
            if (!imp && view.Seat.SeatId == "tess" && prefix == "vote:")
            {
                foreach (var line in view.Dialogue.Reverse())
                {
                    foreach (var suspect in new[] { "beacon", "moth" })
                    {
                        if (line.Text.Equals($"pilot: I suspect {suspect}", StringComparison.OrdinalIgnoreCase)
                            && Exact(view, prefix + suspect) is { } vote) return vote;
                    }
                }
            }
            return target ?? Exact(view, skip);
        }
    }

    private sealed class LocalRuntime : RoomRuntime
    {
        private string? lastRoute;
        private bool followed;

        protected override string? Choose(SeatView view)
        {
            var seat = view.Seat.SeatId;
            var imp = view.Role == "imp";
            if (view.Phase == "discuss")
                return Meeting(view, "chat:", bluff: seat == "tess");
            if (view.Phase == "vote")
                return Meeting(view, "vote:", bluff: true);
            if (view.Phase != "play")
                return null;

            var living = view.LifeState == SeatLifeState.Living;
            if (imp && living && First(view, "kill:") is { } kill)
                return kill;
            if (!imp && living && First(view, "report:") is { } report)
                return report;
            if (!imp && Route(view, "work:") is { } work)
                return work;

            var go = Route(view, "go:");
            var follow = living ? First(view, "follow:") : null;
            // Beacon pairs up when safe. Moth alternates a cover route with pursuit as impostor;
            // Tess goes straight to work or closes in as soon as a target is visible.
            if (follow is not null && (!followed || go is null) && (seat == "beacon" || imp)
                && !(imp && seat == "moth" && lastRoute is null && go is not null))
            {
                followed = true;
                return follow;
            }
            if (go is not null)
            {
                followed = false;
                return lastRoute = go;
            }
            if (follow is not null)
                return follow;
            return imp && living ? Route(view, "work:") : null;
        }

        private string? Route(SeatView view, string prefix)
        {
            string? first = null;
            string? next = null;
            var moth = view.Seat.SeatId == "moth";
            foreach (var action in view.LegalActions)
            {
                var id = action.ChoiceId;
                if (!id.StartsWith(prefix, StringComparison.Ordinal))
                    continue;
                first ??= id;
                if (id != lastRoute && (next is null || moth))
                    next = id;
            }
            return next ?? first;
        }
    }

    private sealed class RoomRulesRuntime : RoomRuntime
    {
        protected override string? Choose(SeatView view)
        {
            var imp = view.Role == "imp";
            if (view.Phase == "discuss")
                return Meeting(view, "chat:", bluff: false);
            if (view.Phase == "vote")
                return Meeting(view, "vote:", bluff: true);
            if (view.Phase != "play")
                return null;

            var living = view.LifeState == SeatLifeState.Living;
            if (imp)
                return living ? First(view, "kill:") ?? First(view, "follow:") ?? First(view, "go:") ?? First(view, "work:") : null;
            return (living ? First(view, "report:") : null) ?? First(view, "work:") ?? First(view, "go:")
                ?? (living ? First(view, "follow:") : null);
        }
    }
}

internal sealed record RoomRequest(string? Op, string? SeatId, long? Revision, string? Phase, string? Role, bool? Dead,
    int? TtlMs, string[]? Facts, string[]? Chat, RoomChoice[]? Choices, string? ChoiceId, Guid? SubmissionId, bool? Confirmed);

internal sealed record RoomChoice(string? Id, string? Label);

internal sealed record RoomReply(bool Ok, string? Reason = null, string? SeatId = null, string? ChoiceId = null,
    Guid? SubmissionId = null, string? Controller = null, long? Generation = null);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull, UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
    AllowDuplicateProperties = false)]
[JsonSerializable(typeof(RoomRequest))]
[JsonSerializable(typeof(RoomReply))]
internal sealed partial class RoomJson : JsonSerializerContext;
