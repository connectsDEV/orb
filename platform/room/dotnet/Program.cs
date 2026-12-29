using System.Security.Cryptography;
using System.Text.Json;

namespace Beacon.Conformance;

internal static class Program
{
    private static int Main(string[] args)
    {
        if (args.Length > 1)
        {
            Console.Error.WriteLine("Usage: Beacon.Conformance [beacon-v2.json]");
            return 2;
        }
        using var fixture = JsonDocument.Parse(File.ReadAllBytes(args.Length == 1 ? args[0]
            : Path.Combine(AppContext.BaseDirectory, "beacon-v2.json")));
        using var scratch = new ScratchDirectory();
        var spec = fixture.RootElement;
        Equal("bagle/room/v2", Text(spec.GetProperty("contract")), "contract version");
        var endpoints = spec.GetProperty("endpoints");
        var rules = new Rules(spec.GetProperty("turnMs").GetInt32(), spec.GetProperty("maxTurns").GetInt32(),
            endpoints.GetProperty("L").GetInt32(), endpoints.GetProperty("R").GetInt32());
        var variants = new List<object>();
        var initial = spec.GetProperty("initial");
        var watchers = spec.GetProperty("watchers").EnumerateArray().Select(e => e.GetString()!).ToArray();
        int run = 0;
        Replay Open() => new(rules, initial, watchers, Path.Combine(scratch.Path, $"{++run}.json"));
        using var main = Open();
        var steps = main.Run(spec.GetProperty("steps"));
        var effects = main.Effects();
        AssertJson(spec.GetProperty("effects"), effects, "main effects");
        foreach (var variant in spec.GetProperty("variants").EnumerateArray())
        {
            using var replay = Open();
            var observed = replay.Variant(variant);
            AssertJson(variant, observed, Text(variant.GetProperty("case"))!);
            variants.Add(observed);
        }
        using (var hold = Open())
        {
            hold.ExpectFenced(main.SessionFor("Cy"));
            hold.CheckHoldAndShutdown();
        }
        using (var recoveredDrain = Open()) recoveredDrain.CheckUncommittedRecovery();
        Console.WriteLine(JsonSerializer.Serialize(new
        {
            fixture = Text(spec.GetProperty("fixture")), steps, effects, variants,
            // Trusted conformance output, not a member projection or a settlement attestation.
            receipts = main.Room.Effects.Select(e => new { key = e.Receipt.Key, holder = e.Holder,
                submissionId = e.Receipt.Id }).ToArray(),
        }));
        return 0;
    }

    private sealed class Replay : IDisposable
    {
        private readonly Rules rules;
        private readonly string checkpointPath;
        private readonly byte[] fingerprintKey = RandomNumberGenerator.GetBytes(32);
        private readonly Dictionary<string, MemberLink> members = [];
        private readonly Dictionary<string, Guid> bindings = [];
        private readonly Dictionary<string, (Guid Id, string Holder, int Revision)> receipts = [];

        public Replay(Rules rules, JsonElement initial, string[] watchers, string checkpointPath)
        {
            this.rules = rules;
            this.checkpointPath = checkpointPath;
            Room = LocalBeaconRoom.Create(rules, checkpointPath, fingerprintKey, initial.GetProperty("position").GetInt32());
            foreach (var name in new[] { "L", "R" }.Select(side => Text(initial.GetProperty(side))!.Split(':')[0]).Concat(watchers))
            {
                var session = Room.Join(name);
                members.Add(name, new(session));
            }
            foreach (var side in new[] { "L", "R" })
            {
                var holder = Text(initial.GetProperty(side))!;
                var member = holder.Split(':')[0];
                Equal("offered", Offer(side, member), "initial offer");
                Equal(holder, Claim(member, side), "initial claim");
            }
            var board = Observe("Dee").Public;
            AssertJson(initial, new { turn = board.Turn, position = board.Position, board.L, board.R, winner = board.Winner },
                "initial board");
            CheckViews();
        }

        public LocalBeaconRoom Room { get; private set; }

        public List<object?[]> Run(JsonElement rows)
        {
            var output = new List<object?[]>();
            foreach (var row in rows.EnumerateArray())
            {
                var elapsed = row[0].GetInt32();
                var operation = Text(row[1]);
                string Arg(int index) => Text(row[index])!;
                Room.Advance(elapsed);
                object?[] tail = operation switch
                {
                    "action" => [Arg(2), Arg(3), Arg(4), Act(Arg(2), Arg(3), Arg(4))],
                    "acknowledge" => [Arg(2), Acknowledge(Arg(2))],
                    "inspect" => Inspect(Arg(2)),
                    "resolve" => Resolved(),
                    "revoke" => [Arg(2), Room.Revoke(bindings[Arg(2)])],
                    "offer" => [Arg(2), Arg(3), Offer(Arg(2), Arg(3))],
                    "claim" => [Arg(2), Arg(3), Claim(Arg(2), Arg(3))],
                    "commit" => Commit(Arg(2)),
                    "restart" => Restart(elapsed),
                    "disconnect" => Disconnect(Arg(2)),
                    "resume" => [Arg(2), Resume(Arg(2))],
                    _ => throw new InvalidOperationException($"Unexpected Beacon operation: {operation}."),
                };
                object?[] observed = [elapsed, operation, .. tail];
                AssertJson(row, observed, $"{operation} at {elapsed} ms");
                CheckViews();
                Room.Save(); // Persist the clock and delivered cursors before advancing the script.
                output.Add(observed);
            }
            return output;
        }

        private string Act(string holder, string key, string choice, int? revision = null)
        {
            var binding = bindings[holder];
            var member = members[holder.Split(':')[0]];
            var seen = receipts.TryGetValue(key, out var original);
            var turn = revision ?? (seen ? original.Revision : key == "extra" ? 1 : Room.Turn);
            var result = Room.Action(member.Session, binding, turn, key, choice);
            if (result.SubmissionId is { } id)
            {
                if (seen) Equal(original.Id, id, $"receipt replay for {key}");
                else
                {
                    if (id == Guid.Empty || receipts.Values.Any(r => r.Id == id))
                        throw new InvalidOperationException("SDK submission IDs are missing or not unique.");
                    receipts.Add(key, (id, holder, turn));
                }
            }
            return result.Status;
        }

        private object?[] Commit(string key)
        {
            Room.Commit(receipts[key].Id);
            return [key];
        }

        private string Acknowledge(string key)
        {
            var id = receipts[key].Id;
            var outcome = Room.Commit(id);
            var ack = Room.Acknowledge(id, outcome);
            Equal<Guid?>(id, ack.SubmissionId, $"acknowledgment receipt for {key}");
            return ack.Status;
        }

        private string Offer(string seat, string target)
        {
            var result = Room.OfferSeat(seat, members[target].Session.MemberId);
            if (result.Id is { } id)
            {
                foreach (var name in members.Where(pair => pair.Value.Connected).Select(pair => pair.Key))
                    Equal(name == target, Observe(name).Offers.Any(o => o.Id == id), $"directed offer to {name}");
            }
            return result.Status;
        }

        private string Claim(string member, string seat)
        {
            var offer = Observe(member).Offers.Single(o => o.Seat == seat);
            var binding = Room.Claim(members[member].Session, offer.Id);
            var label = Room.Label(binding);
            bindings.Add(label, binding.Id);
            return label;
        }

        private object?[] Inspect(string member)
        {
            var intent = Observe(member).Private;
            if (intent is null) return [member, null, null, null];
            var key = receipts.Single(pair => pair.Value.Id == intent.SubmissionId).Key;
            return [member, key, intent.Choice, intent.Status];
        }

        private object?[] Resolved()
        {
            var board = Observe("Dee").Public;
            return [board.Winner is null ? board.Turn - 1 : board.Turn, board.Position, board.L, board.R, board.Winner];
        }

        private Projection Observe(string name)
        {
            var link = members[name];
            var view = Room.Observe(link.Session);
            link.After = view.Cursor;
            return view;
        }

        private void CheckViews()
        {
            foreach (var (name, link) in members.Where(pair => pair.Value.Connected))
            {
                var view = Observe(name);
                Equal(Room.Public, view.Public, $"common board for {name}");
                if (view.Private is { } intent)
                {
                    var receipt = receipts.Single(pair => pair.Value.Id == intent.SubmissionId).Value;
                    Equal(view.Authority, receipt.Holder, $"no off-seat intent in {name}'s projection");
                    Equal(name, receipt.Holder.Split(':')[0], $"no off-member receipt in {name}'s projection");
                }
                if (view.Authority == "spectator" || view.Public.Winner is not null)
                    Equal(0, view.Choices.Length, $"no controls for {name}");
                if (view.Offers.Any(o => o.MemberId != link.Session.MemberId))
                    throw new InvalidOperationException("An offer escaped its intended recipient.");
            }
        }

        private object?[] Restart(int elapsed)
        {
            // Discard the room, game, native authority and all transport sessions. Reopen only
            // from the disk cut; fixture keys and last acknowledged cursors are client-owned.
            Room = LocalBeaconRoom.Restore(rules, checkpointPath, fingerprintKey);
            Room.Advance(elapsed);
            foreach (var link in members.Values) link.Connected = false;
            return [];
        }

        private object?[] Disconnect(string member)
        {
            var link = members[member];
            Room.Disconnect(link.Session);
            link.Connected = false;
            ExpectFenced(link.Session);
            return [member];
        }

        private string Resume(string member)
        {
            var link = members[member];
            var old = link.Session;
            var resumed = Room.Resume(old.MemberId, link.After);
            link.Session = resumed.Session;
            link.After = resumed.View.Cursor;
            link.Connected = true;
            Equal(old.Epoch + 1, link.Session.Epoch, $"fresh epoch for {member}");
            ExpectFenced(old);
            return resumed.View.Authority;
        }

        public Session SessionFor(string member) => members[member].Session;

        public void ExpectFenced(Session session)
        {
            try { Room.Observe(session); }
            catch (InvalidOperationException e) when (e.Message == "Connection fenced.") { return; }
            throw new InvalidOperationException("Old transport still has access to a projection.");
        }

        public string[][] Effects(int skip = 0) => Room.Effects.Skip(skip).Select(e => new[] { e.Receipt.Key, e.Holder }).ToArray();

        public object Variant(JsonElement variant)
        {
            var name = Text(variant.GetProperty("case"))!;
            switch (name)
            {
                case "reverse-first-turn":
                    var steps = Run(variant.GetProperty("steps"));
                    return new { @case = name, steps, position = Room.Public.Position, effects = Effects() };
                case "committed-before-revoke":
                case "drain-across-deadline":
                    StartTurnTwo();
                    var committed = name == "committed-before-revoke";
                    Room.Advance(3100);
                    Equal("proposed", Act("Bo:1", "old", "push"), "old controller dispatch");
                    if (committed) Commit("old");
                    Room.Advance(3110);
                    Equal("draining", Room.Revoke(bindings["Bo:1"]), "old controller fenced");
                    Equal(null, Observe("Bo").Private, "revoked view");
                    Equal("pending_effect", Offer("R", "Cy"), "no reassignment before acknowledgment");
                    if (committed)
                    {
                        Room.Advance(3150);
                        Equal("applied", Acknowledge("old"), "late prior commit");
                        Equal("offered", Offer("R", "Cy"), "reassignment after late applied acknowledgment");
                        var replacement = Claim("Cy", "R");
                        Equal(null, Observe("Cy").Private, "replacement cannot see old intent");
                        var replacementAction = Act(replacement, "replacement", "push");
                        Room.Advance(6000);
                        CheckViews();
                        return new { @case = name, position = Room.Public.Position, effects = Effects(2), replacementAction };
                    }
                    Room.Advance(6000);
                    var draining = Observe("Dee").Public;
                    Equal(3, draining.Turn, "drain cannot stop the clock");
                    Equal("pending_effect", Offer("R", "Cy"), "deadline cannot release pending effect");
                    Equal("rejected", Acknowledge("old"), "reconcile fenced action after cutoff");
                    Equal("vacant", Observe("Dee").Public.R, "late rejection releases drain");
                    Equal(draining.Position, Room.Public.Position, "late rejection does not rewind the board");
                    return new { @case = name, position = draining.Position, effects = Effects(2), authorityR = draining.R };
                case "at-deadline":
                    var deadline = variant.GetProperty("atMs").GetInt32();
                    Room.Advance(deadline);
                    var error = Act("Ada:1", "due", "push", revision: 1);
                    return new { @case = name, atMs = deadline, error, position = Room.Public.Position, effects = Effects() };
                case "timeout":
                    var side = Text(variant.GetProperty("firstPush"));
                    if (side is not null)
                    {
                        var holder = side == "L" ? "Ada:1" : "Bo:1";
                        Room.Advance(100);
                        Equal("proposed", Act(holder, "first", "push"), "timeout opening action");
                        Equal("applied", Acknowledge("first"), "timeout opening acknowledgment");
                    }
                    var end = variant.GetProperty("atMs").GetInt32();
                    Room.Advance(end);
                    var final = Observe("Dee").Public;
                    Equal(rules.MaxTurns, final.Turn, "timeout resolves the last turn");
                    CheckViews();
                    Room.Advance(checked(end + rules.TurnMs));
                    Equal(final, Observe("Dee").Public, "finished board stays frozen");
                    return new { @case = name, firstPush = side, atMs = end, position = final.Position, winner = final.Winner };
                default: throw new InvalidOperationException($"Unexpected variant: {name}.");
            }
        }

        private void StartTurnTwo()
        {
            Room.Advance(100);
            Equal("proposed", Act("Ada:1", "l1", "push"), "first left simultaneous push");
            Equal("applied", Acknowledge("l1"), "first left acknowledgment");
            Room.Advance(200);
            Equal("proposed", Act("Bo:1", "r1", "push"), "first right simultaneous push");
            Equal("applied", Acknowledge("r1"), "first right acknowledgment");
            Room.Advance(3000);
            Equal(2, Room.Turn, "start of turn two");
            Equal(4, Room.Public.Position, "first turn simultaneous pushes cancel");
        }

        public void CheckHoldAndShutdown()
        {
            Room.Advance(100);
            var centre = Room.Public.Position;
            Equal("illegal_choice", Act("Ada:1", "illegal", "move-two"), "illegal choice");
            Equal("forbidden", Room.Action(members["Ada"].Session, bindings["Bo:1"], 1, "steal", "push").Status,
                "wrong seat");
            Equal("proposed", Act("Ada:1", "hold", "hold"), "explicit hold");
            Equal("applied", Acknowledge("hold"), "explicit hold receipt");
            Equal("already_acted", Act("Ada:1", "again", "push"), "hold consumes the decision");
            Equal("conflict", Room.Acknowledge(receipts["hold"].Id, "rejected").Status, "conflicting terminal outcome");
            Equal("unavailable", Room.Acknowledge(Guid.NewGuid(), "applied").Status, "unknown receipt");
            Room.Advance(3000);
            Equal(centre, Room.Public.Position, "hold is not a push");
            Equal("proposed", Act("Bo:1", "at-close", "push"), "dispatch pending at shutdown");
            Room.Close();
            Equal("rejected", Acknowledge("at-close"), "game-only reconciliation after close");
            Equal("applied", Room.Acknowledge(receipts["hold"].Id, "applied").Status, "terminal replay after close");
            Equal(1, Effects().Length, "no effects added during shutdown");
        }

        public void CheckUncommittedRecovery()
        {
            Equal("proposed", Act("Bo:1", "pending", "push"), "unconfirmed native dispatch");
            Equal("draining", Room.Revoke(bindings["Bo:1"]), "drain before reopen");
            Restart(0);
            Equal("spectator", Resume("Bo"), "reopen cannot restore revoked authority");
            Equal("revoked", Act("Bo:1", "pending", "push"), "revoked member cannot replay the receipt");
            Equal("pending_effect", Offer("R", "Cy"), "persisted unresolved submission still blocks assignment");
            Equal("rejected", Acknowledge("pending"), "reopen reconciles fenced submission without re-execution");
            Equal("vacant", Observe("Bo").Public.R, "recovered drain clears after acknowledgment");
            Equal(0, Effects().Length, "a recovered revoked proposal was never applied");
        }

        public void Dispose()
        {
            Room.Dispose();
            CryptographicOperations.ZeroMemory(fingerprintKey);
        }
    }

    private sealed class MemberLink(Session session)
    {
        public Session Session { get; set; } = session;
        public Cursor? After { get; set; }
        public bool Connected { get; set; } = true;
    }

    private sealed class ScratchDirectory : IDisposable
    {
        public string Path { get; } = Directory.CreateTempSubdirectory("bagle-beacon-").FullName;
        public void Dispose() => Directory.Delete(Path, recursive: true);
    }

    private static string? Text(JsonElement value) => value.ValueKind == JsonValueKind.Null ? null : value.GetString();

    private static void Equal<T>(T expected, T actual, string context)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new InvalidOperationException($"{context}: expected {expected}, got {actual}.");
    }

    private static void AssertJson(JsonElement expected, object actual, string context)
    {
        var observed = JsonSerializer.SerializeToElement(actual);
        if (!JsonElement.DeepEquals(expected, observed))
            throw new InvalidOperationException($"{context}: expected {expected.GetRawText()}, got {observed.GetRawText()}.");
    }
}
