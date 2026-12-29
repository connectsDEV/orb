using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Bagle.Sdk;

namespace Beacon.Conformance;

// A fixture host, not a second implementation of the v2 wire protocol. SDK match-global
// generations are kept inside native leases; the transcript labels are seat-local.
internal sealed record Binding(Guid Id, Guid MemberId, string Seat, int Generation)
{
    public bool Revoked { get; set; }
}
internal sealed record Member(Guid Id, string Name)
{
    public int Epoch { get; set; }
    public long Sequence { get; set; }
}
internal sealed record Offer(Guid Id, string Seat, Guid MemberId, int ExpiresAt);
internal sealed record Receipt(Guid Id, Guid BindingId, string Seat, string Key, string Fingerprint)
{
    public string Status { get; set; } = "proposed";
}
internal sealed record Session(Guid MemberId, int Epoch, Guid ConnectionId);
internal sealed record Cursor(int Epoch, long Sequence);
internal sealed record Board(int Turn, int Position, string L, string R, string? Winner);
internal sealed record PrivateIntent(Guid SubmissionId, string Choice, string Status);
internal sealed record Projection(Board Public, string Authority, PrivateIntent? Private, string[] Choices,
    IReadOnlyList<Offer> Offers, Cursor Cursor);
internal sealed record ActionReply(string Status, Guid? SubmissionId = null);

internal sealed class RoomCut
{
    public List<Member> Members { get; init; } = [];
    public List<Binding> Bindings { get; init; } = [];
    public List<Receipt> Receipts { get; init; } = [];
    public List<Offer> Offers { get; init; } = [];
    public bool Closed { get; set; }
}
internal sealed record Checkpoint(RoomCut Room, GameCut Game);

internal sealed class LocalBeaconRoom : IDisposable
{
    private readonly Rules rules;
    private readonly string checkpointPath;
    private readonly byte[] fingerprintKey;
    private readonly Checkpoint cut;
    private readonly BeaconGame game;
    private readonly SeatAuthority authority;
    private readonly Dictionary<Guid, SeatLease> leases = [];
    private readonly Dictionary<Guid, GameActionSubmissionIdentity> nativePending = [];
    private readonly Dictionary<Guid, Session> connections = [];

    private LocalBeaconRoom(Rules rules, string path, byte[] key, Checkpoint cut)
    {
        this.rules = rules;
        checkpointPath = path;
        fingerprintKey = key;
        this.cut = cut;
        game = new(rules, cut.Game);
        authority = new(game, new RoomClock(game));
        if (!cut.Room.Closed)
            foreach (var holder in cut.Room.Bindings.Where(b => !b.Revoked)) BindNative(holder);
    }

    public static LocalBeaconRoom Create(Rules rules, string path, byte[] key, int position) =>
        new(rules, path, key, new(new(), new() { Position = position }));

    public static LocalBeaconRoom Restore(Rules rules, string path, byte[] key) =>
        new(rules, path, key, JsonSerializer.Deserialize<Checkpoint>(File.ReadAllBytes(path))
            ?? throw new InvalidOperationException("Missing Beacon checkpoint."));

    public int Turn => game.Turn;
    public Board Public => new(Turn, game.Position, Label("L"), Label("R"), game.Winner);
    public IEnumerable<(Receipt Receipt, string Holder)> Effects => game.AppliedIds.Select(id =>
    {
        var receipt = FindReceipt(id) ?? throw new InvalidOperationException("Unattributed committed effect.");
        return (receipt, Label(GetBinding(receipt.BindingId)));
    });

    public Session Join(string name)
    {
        RequireOpen();
        var member = new Member(Guid.NewGuid(), name);
        cut.Room.Members.Add(member);
        return Connect(member);
    }

    public (Session Session, Projection View) Resume(Guid memberId, Cursor? after)
    {
        // The fixture driver supplies the authenticated member, not a caller-controlled wire field.
        RequireOpen();
        var member = GetMember(memberId);
        if (after is { } cursor && (cursor.Epoch > member.Epoch
            || (cursor.Epoch == member.Epoch && cursor.Sequence > member.Sequence)))
            throw new InvalidOperationException("Future delivery cursor.");
        var session = Connect(member);
        return (session, Observe(session)); // No replay history: always give a fresh filtered snapshot.
    }

    private Session Connect(Member member)
    {
        member.Sequence = 0;
        var session = new Session(member.Id, ++member.Epoch, Guid.NewGuid());
        connections[member.Id] = session;
        return session;
    }

    public void Disconnect(Session session)
    {
        RequireSession(session);
        connections.Remove(session.MemberId);
    }

    public Projection Observe(Session session)
    {
        var member = RequireSession(session);
        var holder = cut.Room.Bindings.Find(b => !b.Revoked && b.MemberId == member.Id);
        var view = holder is not null ? leases[holder.Id].ReadView() : null;
        PrivateIntent? observation = null;
        if (view?.Observations.SingleOrDefault() is { } visible)
        {
            var intent = JsonSerializer.Deserialize<Intent>(visible)
                ?? throw new InvalidOperationException("Invalid classified Beacon intent.");
            var receipt = FindReceipt(intent.SubmissionId)
                ?? throw new InvalidOperationException("SDK view returned an untracked receipt.");
            observation = new(intent.SubmissionId, intent.Choice, receipt.Status);
        }
        return new(Public, holder is null ? "spectator" : Label(holder), observation,
            view?.LegalActions.Select(a => a.ChoiceId).ToArray() ?? [],
            cut.Room.Offers.Where(o => o.MemberId == member.Id && o.ExpiresAt > game.Now).ToArray(),
            new(member.Epoch, ++member.Sequence));
    }

    public (string Status, Guid? Id) OfferSeat(string seat, Guid memberId)
    {
        RequireOpen();
        if (seat is not ("L" or "R") || cut.Room.Members.All(m => m.Id != memberId)
            || game.Winner is not null || Holder(seat) is not null) return ("unavailable", null);
        if (Pending(seat) is { } pending)
        {
            // On the live SDK instance, the native pending effect itself blocks reassignment.
            // After reopening, the public API cannot recreate that native pending operation;
            // the durable reservation continues to fence this seat until lookup + ack.
            if (nativePending.ContainsKey(pending.Id) && authority.Bind(seat).IdleReason != SeatIdleReason.PendingGameEffect)
                throw new InvalidOperationException("Native authority did not hold the draining seat.");
            return ("pending_effect", null);
        }
        cut.Room.Offers.RemoveAll(o => o.Seat == seat);
        var offer = new Offer(Guid.NewGuid(), seat, memberId, game.Deadline);
        cut.Room.Offers.Add(offer);
        return ("offered", offer.Id);
    }

    public Binding Claim(Session session, Guid offerId)
    {
        var member = RequireSession(session);
        var offer = cut.Room.Offers.Find(o => o.Id == offerId && o.MemberId == member.Id && o.ExpiresAt > game.Now);
        if (offer is null || game.Winner is not null || Holder(offer.Seat) is not null || Pending(offer.Seat) is not null
            || cut.Room.Bindings.Any(b => b.MemberId == member.Id && !b.Revoked))
            throw new InvalidOperationException("Seat offer unavailable.");
        var generation = cut.Room.Bindings.Where(b => b.Seat == offer.Seat).Select(b => b.Generation).DefaultIfEmpty().Max();
        var binding = new Binding(Guid.NewGuid(), member.Id, offer.Seat, generation + 1);
        BindNative(binding);
        cut.Room.Bindings.Add(binding);
        cut.Room.Offers.RemoveAll(o => o.MemberId == member.Id || o.Seat == offer.Seat);
        return binding;
    }

    private void BindNative(Binding binding)
    {
        var native = authority.Bind(binding.Seat).Lease ?? throw new InvalidOperationException("SDK denied a valid seat bind.");
        leases.Add(binding.Id, native);
        game.Activate(native, binding.Id);
    }

    public string Revoke(Guid bindingId)
    {
        RequireOpen();
        var holder = GetBinding(bindingId);
        var native = leases[holder.Id];
        if (!authority.Revoke(native) || native.ReadView() is not null)
            throw new InvalidOperationException("SDK failed to revoke access.");
        game.Fence(native);
        holder.Revoked = true;
        Save();
        return Label(holder.Seat);
    }

    public ActionReply Action(Session session, Guid bindingId, int revision, string key, string choice)
    {
        var member = RequireSession(session);
        var binding = GetBinding(bindingId);
        if (binding.MemberId != member.Id) return new("forbidden");
        if (binding.Revoked)
        {
            if (leases.TryGetValue(bindingId, out var revoked)
                && revoked.Propose(new(revoked.Seat, revoked.Generation, revision, Guid.NewGuid(), choice)).Rejection
                    != ActionRejection.Revoked)
                throw new InvalidOperationException("SDK admitted a revoked controller.");
            return new("revoked");
        }
        var fingerprint = Convert.ToHexString(HMACSHA256.HashData(fingerprintKey, Encoding.UTF8.GetBytes($"{revision}:{choice}")));
        if (cut.Room.Receipts.Find(r => r.BindingId == bindingId && r.Key == key) is { } prior)
            return prior.Fingerprint == fingerprint ? new(prior.Status, prior.Id) : new("conflict");
        if (game.Now >= revision * rules.TurnMs) return new("expired");
        if (revision != game.Turn || game.Winner is not null) return new("stale");
        if (Pending(binding.Seat) is not null) return new("pending_effect");
        if (game.HasActed(binding.Seat)) return new("already_acted");
        var lease = leases[binding.Id];
        _ = lease.ReadView() ?? throw new InvalidOperationException("Active native lease was revoked.");
        var proposal = new ActionProposal(lease.Seat, lease.Generation, revision, Guid.NewGuid(), choice);
        var dispatch = lease.Propose(proposal);
        if (dispatch.Rejection == ActionRejection.IllegalChoice) return new("illegal_choice");
        if (dispatch.Status != ActionStatus.Submitted || dispatch.SubmissionId is not { } id || id == Guid.Empty)
            throw new InvalidOperationException($"Unexpected native dispatch: {dispatch.Rejection}.");
        nativePending.Add(id, new(dispatch.Seat, dispatch.Generation, dispatch.ProposalId));
        cut.Room.Receipts.Add(new(id, binding.Id, binding.Seat, key, fingerprint));
        // TrySubmit only stages the native request locally. This writes the request and
        // idempotency reservation together before its separately ordered game decision.
        Save();
        return new("proposed", id);
    }

    public string Commit(Guid id)
    {
        var outcome = game.Lookup(id);
        if (outcome is null)
        {
            outcome = game.ResolveSubmission(id);
            Save();
        }
        return outcome.Applied ? "applied" : "rejected";
    }

    public ActionReply Acknowledge(Guid id, string outcome)
    {
        if (FindReceipt(id) is not { } receipt) return new("unavailable");
        if (receipt.Status != "proposed")
            return receipt.Status == outcome ? new(outcome, id) : new("conflict");
        var gameOutcome = game.Lookup(id) ?? throw new InvalidOperationException("No durable outcome to acknowledge.");
        if (gameOutcome.ControllerId != receipt.BindingId || gameOutcome.Seat != receipt.Seat
            || outcome != (gameOutcome.Applied ? "applied" : "rejected")) return new("conflict");
        if (nativePending.Remove(id, out var original))
        {
            var applied = gameOutcome.Applied;
            var ack = authority.Acknowledge(new(id, applied ? EffectOutcome.Confirmed : EffectOutcome.Rejected));
            if (ack is null || ack.SubmissionId != id || ack.Seat != original.Seat || ack.Generation != original.Generation
                || ack.ProposalId != original.ProposalId || ack.Status != (applied ? ActionStatus.Confirmed : ActionStatus.Rejected))
                throw new InvalidOperationException("Native acknowledgment lost its original attribution.");
        }
        receipt.Status = outcome;
        Save();
        return new(outcome, id);
    }

    public void Advance(int elapsed)
    {
        RequireOpen();
        game.Advance(elapsed);
        cut.Room.Offers.RemoveAll(o => o.ExpiresAt <= game.Now);
    }

    public void Close()
    {
        RequireOpen();
        foreach (var holder in cut.Room.Bindings.Where(b => !b.Revoked))
        {
            game.Fence(leases[holder.Id]);
            holder.Revoked = true;
        }
        authority.EndMatch();
        connections.Clear();
        cut.Room.Offers.Clear();
        cut.Room.Closed = true;
        Save();
    }

    public void Dispose()
    {
        if (!cut.Room.Closed) Close();
    }

    public void Save()
    {
        var temporary = checkpointPath + ".temp";
        using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(stream, cut);
            stream.Flush(flushToDisk: true);
        }
        File.Move(temporary, checkpointPath, overwrite: true);
    }

    public string Label(Binding binding) => $"{GetMember(binding.MemberId).Name}:{binding.Generation}";
    private string Label(string seat) => Holder(seat) is { } holder ? Label(holder) : Pending(seat) is null ? "vacant" : "draining";
    private Binding? Holder(string seat) => cut.Room.Bindings.Find(b => b.Seat == seat && !b.Revoked);
    private Receipt? Pending(string seat) => cut.Room.Receipts.Find(r => r.Seat == seat && r.Status == "proposed");
    private Receipt? FindReceipt(Guid id) => cut.Room.Receipts.Find(r => r.Id == id);
    private Binding GetBinding(Guid id) => cut.Room.Bindings.Single(b => b.Id == id);
    private Member GetMember(Guid id) => cut.Room.Members.Single(m => m.Id == id);
    private void RequireOpen()
    {
        if (cut.Room.Closed) throw new InvalidOperationException("Room closed.");
    }
    private Member RequireSession(Session session)
    {
        RequireOpen();
        if (!connections.TryGetValue(session.MemberId, out var current) || current != session)
            throw new InvalidOperationException("Connection fenced.");
        return GetMember(session.MemberId);
    }

    private sealed record GameActionSubmissionIdentity(SeatAddress Seat, long Generation, Guid ProposalId);
    private sealed class RoomClock(BeaconGame game) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => BeaconGame.Start.AddMilliseconds(game.Now);
    }
}
