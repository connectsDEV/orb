using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using Bagle.Sdk;

namespace Beacon.Conformance;

internal sealed record Scope(string ProjectId, string BuildId, string RoomId);
internal sealed record Holder(Guid ControllerId, string MemberId, string SeatId, long Generation, string Name)
{
    public string Label => $"{Name}:{Generation}";
}
internal sealed record NativeDispatch(Guid Id, Holder Holder, int Turn);
internal sealed record Entry(string SubmissionId, NativeDispatch? Dispatch)
{
    public bool Reported { get; set; }
}
internal sealed record NativeCut(Scope Scope, long StartMs, GameCut Game)
{
    public long Tick { get; set; } = -1;
    public Dictionary<string, Holder> Holders { get; init; } = [];
    public Dictionary<string, long> Fences { get; init; } = [];
    public Dictionary<string, Entry> Journal { get; init; } = [];
    public HashSet<long> Checkpoints { get; init; } = [];
    public List<DirectedEvent> Events { get; init; } = [];
    public Dictionary<string, string> TerminalLabels { get; init; } = [];
    public Dictionary<string, ExchangeReply> Exchanges { get; init; } = [];
}
internal sealed record ExchangeReply(string Op, JsonElement Data, JsonElement Result);
internal sealed record EventAuthority(string SeatId, long Generation);
internal sealed record RecordedIntent(string SubmissionId, string SeatId, int Turn);
internal sealed record DirectedEvent(string MemberId, EventAuthority Authority, string Name, RecordedIntent Value);
internal sealed record VisibleIntent(string SubmissionId, string Choice, string Status);

// This pipe is private to the trusted local fixture host. The packaged room provides
// membership, transport, client replay and the room side of the effect journal.
internal sealed class NativeBeacon : IDisposable
{
    private const string Version = "bagle/room/v2";
    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);
    private readonly NativeCut cut;
    private readonly string path;
    private readonly Rules rules;
    private readonly BeaconGame game;
    private readonly SeatAuthority authority;
    private readonly Dictionary<string, SeatLease> leases = [];
    private readonly Dictionary<Guid, ActionResult> nativePending = [];

    public NativeBeacon(Rules rules, Scope scope, string path, long startMs, int centre)
    {
        this.path = path;
        this.rules = rules;
        cut = File.Exists(path)
            ? JsonSerializer.Deserialize<NativeCut>(File.ReadAllBytes(path)) ?? throw new InvalidDataException("Missing cut.")
            : new(scope, startMs, new() { Position = centre });
        if (cut.Scope != scope || cut.StartMs != startMs) throw new InvalidDataException("Checkpoint scope mismatch.");
        game = new(rules, cut.Game);
        authority = new(game, new GameClock(game));
        // Native leases are volatile. Rebind only the still-authorized game controllers.
        // Do not replay SDK proposals to recover pending effects or manufacture native IDs.
        foreach (var holder in cut.Holders.Values) Bind(holder);
    }

    public void Dispose() => authority.EndMatch();

    public object Invoke(JsonElement message)
    {
        if (message.TryGetProperty("command", out var command)) return command.GetString() switch
        {
            "commit" => Commit(cut.Journal[Text(message, "submissionId")], ClockElapsed(message)),
            "report" => Report(cut.Journal[Text(message, "submissionId")], ClockElapsed(message)),
            "effects" => Effects(),
            _ => throw new InvalidDataException("Unexpected fixture command."),
        };
        var request = message.GetProperty("request");
        var version = Text(request, "version");
        var scope = request.GetProperty("scope");
        var messageId = Text(request, "messageId");
        if (version != Version || cut.Scope != new Scope(Text(scope, "projectId"), Text(scope, "buildId"), Text(scope, "roomId")))
            throw new InvalidDataException("Unexpected trusted exchange scope or version.");
        var data = request.GetProperty("data");
        var op = Text(request, "op");
        if (cut.Exchanges.TryGetValue(messageId, out var previous))
        {
            if (previous.Op != op || !JsonElement.DeepEquals(previous.Data, data))
                return new { version, scope = cut.Scope, messageId, error = "conflict" };
            return new { version, scope = cut.Scope, messageId, result = previous.Result };
        }
        var result = op switch
        {
            "membership" => Membership(data, message.TryGetProperty("label", out var label) ? label.GetString() : null),
            "project" => Project(data),
            "submit" => Submit(data, ClockElapsed(message)),
            "advance" => Advance(data),
            "lookup" => Lookup(data, message.TryGetProperty("reportedOnly", out var reportedOnly) && reportedOnly.GetBoolean()),
            "checkpoint" => Checkpoint(data),
            "restore" => Restore(data),
            _ => throw new InvalidDataException("Unexpected trusted exchange operation."),
        };
        var encoded = JsonSerializer.SerializeToElement(result, WireJson);
        cut.Exchanges.Add(messageId, new(op, data.Clone(), encoded));
        Save(); // Persist response and any mutation as one game-side cut.
        return new { version, scope = cut.Scope, messageId, result = encoded };
    }

    private object Membership(JsonElement data, string? label)
    {
        var change = Text(data, "change");
        var member = Text(data, "memberId");
        var binding = data.GetProperty("authority");
        if (binding.ValueKind == JsonValueKind.Null) return new { accepted = change != "claim" };
        var seat = Text(binding, "seatId");
        if (seat is not ("L" or "R")) return new { accepted = false };
        var generation = binding.GetProperty("generation").GetInt64();
        cut.Holders.TryGetValue(seat, out var held);
        var matches = held is not null && held.MemberId == member && held.Generation == generation;
        if (change == "claim")
        {
            if (matches) return new { accepted = true };
            if (game.Winner is not null || generation <= cut.Fences.GetValueOrDefault(seat)
                || held is not null || Draining(seat)) return new { accepted = false };
            var holder = new Holder(Guid.NewGuid(), member, seat, generation, label ?? member);
            Bind(holder);
            cut.Holders.Add(seat, holder);
        }
        else if (change is "revoke" or "leave")
        {
            cut.Fences[seat] = Math.Max(cut.Fences.GetValueOrDefault(seat), generation);
            if (matches)
            {
                var lease = leases[seat];
                if (!authority.Revoke(lease) || lease.ReadView() is not null)
                    throw new InvalidOperationException("The SDK did not fence the native lease.");
                game.Fence(lease);
                leases.Remove(seat);
                cut.Holders.Remove(seat);
            }
        }
        return new { accepted = true };
    }

    private void Bind(Holder holder)
    {
        var lease = authority.Bind(holder.SeatId).Lease ?? throw new InvalidOperationException("SDK denied a valid seat bind.");
        leases.Add(holder.SeatId, lease);
        game.Activate(lease, holder.ControllerId);
    }

    private object Project(JsonElement data)
    {
        var board = new Board(game.Turn, game.Winner is null ? game.Turn - 1 : game.Turn,
            game.Position, Label("L"), Label("R"), game.Winner);
        var binding = data.GetProperty("authority");
        if (binding.ValueKind != JsonValueKind.Null)
        {
            var seat = Text(binding, "seatId");
            if (cut.Holders.TryGetValue(seat, out var holder) && holder.MemberId == Text(data, "memberId")
                && holder.Generation == binding.GetProperty("generation").GetInt64())
            {
                var view = leases[seat].ReadView() ?? throw new InvalidOperationException("Active native lease is missing.");
                VisibleIntent? intent = null;
                if (view.Observations.SingleOrDefault() is { } observation)
                {
                    var visible = JsonSerializer.Deserialize<Intent>(observation) ?? throw new InvalidDataException("Invalid intent.");
                    var entry = cut.Journal.Values.Single(e => e.Dispatch?.Id == visible.SubmissionId);
                    if (entry.Dispatch?.Holder != holder) throw new InvalidOperationException("SDK projected an off-seat receipt.");
                    if (game.Lookup(visible.SubmissionId)?.Applied == true) intent = new(entry.SubmissionId, visible.Choice, "applied");
                }
                return new
                {
                    @public = board,
                    @private = new { distanceToHome = Math.Abs(game.Position - (seat == "L" ? rules.LeftEnd : rules.RightEnd)), intent },
                    choices = view.LegalActions.Select(a => a.ChoiceId).ToArray(),
                    deadlineMs = game.Winner is null ? (long?)(cut.StartMs + game.Deadline) : null,
                    decisionId = game.Winner is null ? view.Revision.ToString(CultureInfo.InvariantCulture) : null,
                };
            }
        }
        return new { @public = board, @private = (object?)null, choices = Array.Empty<string>(), deadlineMs = (long?)null, decisionId = (string?)null };
    }

    private object Submit(JsonElement data, int elapsed)
    {
        var id = Text(data, "submissionId");
        if (cut.Journal.TryGetValue(id, out var old))
            return new { status = old.Dispatch is not { } dispatch ? "rejected"
                : old.Reported && game.Lookup(dispatch.Id) is { } outcome ? Status(outcome) : "proposed" };
        var seat = Text(data, "seatId");
        var deadline = data.GetProperty("deadlineMs");
        if (!cut.Holders.TryGetValue(seat, out var holder) || holder.MemberId != Text(data, "memberId")
            || holder.Generation != data.GetProperty("generation").GetInt64() || Draining(seat)
            || Text(data, "decisionId") != game.Turn.ToString(CultureInfo.InvariantCulture)
            || deadline.ValueKind != JsonValueKind.Number || deadline.GetInt64() != cut.StartMs + game.Deadline
            || Math.Max(game.Now, elapsed) >= game.Deadline)
            return Refuse(id);
        var lease = leases[seat];
        var view = lease.ReadView() ?? throw new InvalidOperationException("Active native lease is missing.");
        var result = lease.Propose(new(view.Seat, view.Generation, view.Revision, Guid.NewGuid(), Text(data, "choice")));
        if (result.Status != ActionStatus.Submitted || result.SubmissionId is not { } nativeId)
            return Refuse(id);
        nativePending.Add(nativeId, result);
        cut.Journal.Add(id, new(id, new(nativeId, holder, game.Turn)));
        return new { status = "proposed" };
    }

    private object Refuse(string id)
    {
        cut.Journal.Add(id, new(id, null));
        return new { status = "rejected" }; // Invoke persists the refusal with its trusted reply.
    }

    private string Commit(Entry entry, int elapsed) => entry.Dispatch is { } dispatch ? Status(Resolve(dispatch, elapsed)) : "rejected";

    private GameOutcome Resolve(NativeDispatch dispatch, int elapsed)
    {
        if (game.Lookup(dispatch.Id) is { } existing) return existing;
        var outcome = game.ResolveSubmission(dispatch.Id, elapsed);
        Save(); // Journal the effect and intent before the host can receive an acknowledgment.
        return outcome;
    }

    private string Report(Entry entry, int elapsed)
    {
        if (entry.Dispatch is not { } dispatch) return "rejected";
        var outcome = Resolve(dispatch, elapsed);
        if (Publish(entry, dispatch, outcome)) Save();
        return Status(outcome);
    }

    private bool Publish(Entry entry, NativeDispatch dispatch, GameOutcome outcome)
    {
        if (entry.Reported) return false;
        if (nativePending.Remove(dispatch.Id, out var original))
        {
            var applied = outcome.Applied;
            var ack = authority.Acknowledge(new(dispatch.Id, applied ? EffectOutcome.Confirmed : EffectOutcome.Rejected));
            if (ack is null || ack.SubmissionId != dispatch.Id || ack.Seat != original.Seat || ack.Generation != original.Generation
                || ack.ProposalId != original.ProposalId || ack.Status != (applied ? ActionStatus.Confirmed : ActionStatus.Rejected))
                throw new InvalidOperationException("Native acknowledgment lost its original attribution.");
        }
        // After a process restart the public SDK cannot reopen its in-memory pending table.
        // The durable game outcome is the source of truth; never issue another proposal.
        entry.Reported = true;
        if (outcome.Applied)
        {
            var holder = dispatch.Holder;
            cut.Events.Add(new(holder.MemberId, new(holder.SeatId, holder.Generation), "intentRecorded",
                new(entry.SubmissionId, holder.SeatId, dispatch.Turn)));
        }
        return true;
    }

    private object Advance(JsonElement data)
    {
        var tick = data.GetProperty("tick").GetInt64();
        if (tick <= cut.Tick) return new { events = Array.Empty<DirectedEvent>() };
        game.Advance(ClockElapsed(data));
        if (game.Winner is not null && cut.TerminalLabels.Count == 0)
        {
            cut.TerminalLabels.Add("L", Label("L"));
            cut.TerminalLabels.Add("R", Label("R"));
        }
        cut.Tick = tick;
        var events = cut.Events.ToArray();
        cut.Events.Clear();
        return new { events };
    }

    private object Lookup(JsonElement data, bool reportedOnly)
    {
        if (!cut.Journal.TryGetValue(Text(data, "submissionId"), out var entry)) return new { status = "unknown" };
        if (entry.Dispatch is not { } dispatch) return new { status = "rejected" };
        if ((reportedOnly && !entry.Reported) || game.Lookup(dispatch.Id) is not { } outcome)
            return new { status = "proposed" };
        // Terminal lookup is acknowledgment recovery, not a new commit. Persist its
        // drain release and directed outcome with the trusted reply in Invoke.
        Publish(entry, dispatch, outcome);
        return new { status = Status(outcome) };
    }

    private static string Status(GameOutcome outcome) => outcome.Applied ? "applied" : "rejected";
    private int ClockElapsed(JsonElement data) => checked((int)(data.GetProperty("serverTimeMs").GetInt64() - cut.StartMs));

    private object Checkpoint(JsonElement data)
    {
        var tick = data.GetProperty("tick").GetInt64();
        if (tick != cut.Tick) throw new InvalidDataException("The native Beacon checkpoint must match its simulation tick.");
        cut.Checkpoints.Add(tick);
        return new { checkpointId = $"beacon:{tick}", tick };
    }

    private object Restore(JsonElement data)
    {
        var tick = data.GetProperty("tick").GetInt64();
        return new { restored = cut.Checkpoints.Contains(tick) && Text(data, "checkpointId") == $"beacon:{tick}" };
    }

    private object Effects()
    {
        var byNative = cut.Journal.Values.Where(e => e.Dispatch is not null).ToDictionary(e => e.Dispatch!.Id);
        return game.AppliedIds.Select(id => new { submissionId = byNative[id].SubmissionId, nativeId = id, holder = byNative[id].Dispatch!.Holder.Label }).ToArray();
    }

    private bool Draining(string seat) => cut.Journal.Values.Any(e => !e.Reported && e.Dispatch?.Holder.SeatId == seat);
    private string Label(string seat) => cut.TerminalLabels.TryGetValue(seat, out var terminal) ? terminal
        : cut.Holders.TryGetValue(seat, out var holder) ? holder.Label : Draining(seat) ? "draining" : "vacant";
    private static string Text(JsonElement data, string name) => data.GetProperty(name).GetString() ?? throw new InvalidDataException($"Missing {name}.");

    private void Save()
    {
        var temporary = path + ".next";
        using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(stream, cut);
            stream.Flush(flushToDisk: true);
        }
        File.Move(temporary, path, overwrite: true);
    }

    private sealed record Board(int Turn, int ResolvedTurn, int Position,
        [property: JsonPropertyName("L")] string L, [property: JsonPropertyName("R")] string R, string? Winner);
    private sealed class GameClock(BeaconGame game) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => BeaconGame.Start.AddMilliseconds(game.Now);
    }
}
