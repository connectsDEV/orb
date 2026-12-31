using System;
using System.Text;
using Bagle.Room;
using Bagle.Room.Samples;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

static class Program
{
    const string Version = "bagle/room/v2";
    static string Origin => Uri.UriSchemeHttps + Uri.SchemeDelimiter + "beacon.test:9443";
    static RoomBinding Bind() => new(Origin, "beacon-example", "beacon-2.1", "room", "beacon", "2.1", 100);
    static JObject Scope(string room = "room") => new() { ["projectId"] = "beacon-example", ["buildId"] = "beacon-2.1", ["roomId"] = room };
    static RoomSession NewSession() => new(Bind(), new BeaconPayload());

    static void Main()
    {
        JoinAndClaim();
        RevokeAndRejectStaleInput();
        ResumeDoesNotResendAnUncertainAction();
        RefuseInvalidReceiptsAndRedirects();
        ScopeAndEpochAreNotHints();
        RejectAdmissionAndDefinitionMismatches();
        RenderedDecisionDoesNotRetarget();
        UntimedDecisionAcceptsAbsentPrivateObservation();
        StaleEventsDoNotReopenRevokedGenerations();
        LostWithdrawalCanRecoverTheLiveSeat();
        Console.WriteLine("10 offline Room v2 participant scenarios passed.");
    }

    static void JoinAndClaim()
    {
        var room = NewSession();
        var pending = Send(room, RoomOperation.Join, "once");
        Require(pending.Path == "/command" && (string?)Parse(pending)["data"]?["admission"] == "once", "join must send the scoped admission in its command body");
        Require(room.Begin(RoomOperation.Join, 0, "again") == null, "join must not overlap another exchange");
        Reply(room, Envelope(1, Member(Spectator())));
        Require(room.MemberId == "member-a" && room.IsJoined && room.Offers(0).Count == 0, "join should start as spectator");
        ObserveAndOffer(room);
        Require(room.Offers(0).Count == 1, "poll should expose the targeted offer");
        Require(room.Begin(RoomOperation.Claim, 3000, "offer-a") == null, "an offer must not be sent at its expiry");
        Require(room.Begin(RoomOperation.Action, 0, "push") == null, "offer must not confer action privileges");
        Send(room, RoomOperation.Claim, "offer-a");
        Reply(room, Envelope(4, Authority()));
        Require(room.NeedsSnapshot && room.Begin(RoomOperation.Action, 0, "push") == null, "claim reply alone must not authorize a move");
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(5, Holder()));
        var action = Parse(Act(room, "push"))["data"]!;
        Require((string?)action["seatId"] == "R" && (long?)action["generation"] == 2 && (long?)action["revision"] == 3 && (string?)action["choice"] == "push",
            "action must use the server's current authority and revision");
        Reply(room, Envelope(6, Receipt("mine", "proposed")));
        Require((string?)room.Receipt?["status"] == "proposed" && room.BeginAction(room.Decision, "hold", 0) == null,
            "a proposal is not applied and must not allow another decision in that turn");
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(7, Event("outcome", Receipt("unrelated", "applied"))));
        Require((string?)room.Receipt?["status"] == "proposed", "a different submission must not confirm this one");
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(8, Event("outcome", Receipt("mine", "applied"))));
        Require((string?)room.Receipt?["status"] == "applied", "only a matching terminal outcome confirms the proposal");
    }

    static void RevokeAndRejectStaleInput()
    {
        var room = Seated();
        var decision = room.Decision;
        Require(room.BeginInput(decision, JValue.CreateNull(), 100) == null, "input expires exactly at the maximum sample age");
        Require(room.BeginAction(decision, "push", 3000) == null, "the projected deadline is exclusive");
        var frame = Parse(room.BeginInput(decision, JValue.CreateNull(), 0) ?? throw new Exception("live input refused"))["data"]!;
        Require((long?)frame["epoch"] == 1 && (long?)frame["frame"] == 0 && (long?)frame["sampleTick"] == 35 && (long?)frame["generation"] == 2,
            "input must use the issued server tick and lease epoch");
        Reply(room, Envelope(6, new JObject()));
        Require(room.BeginRevoke(decision, 0) != null, "current rendered seat should be withdrawable");
        Require(room.View == null && room.Receipt == null, "withdrawal must synchronously fence the local view");
        Reply(room, Envelope(7, new JObject { ["status"] = "draining" }));
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(8, Spectator()));
        Require(room.View?["private"]?.Type == JTokenType.Null && room.BeginAction(decision, "push", 0) == null,
            "revoked participant must be a spectator with no private state or sendable action");
    }

    static void ResumeDoesNotResendAnUncertainAction()
    {
        var room = Seated();
        var previous = room.Decision;
        Act(room, "push");
        room.LoseConnection();
        Require(room.View == null && room.LastUncertainOperation == RoomOperation.Action, "lost reply must not be misreported as a rejection");
        var resume = Parse(Send(room, RoomOperation.Resume))["data"]!;
        Require((string?)resume["memberId"] == "member-a" && (long?)resume["after"]?["sequence"] == 5, "resume must carry the last consumed cursor, not a new decision");
        Reply(room, Envelope(7, Member(Holder()), epoch: 2));
        Require(room.BeginAction(room.Decision, "push", 0) == null, "the same decision must stay disabled after uncertain delivery");
        Send(room, RoomOperation.Observe);
        Reply(room, Envelope(8, Holder(4), epoch: 2));
        Require(room.BeginAction(previous, "hold", 0) == null, "a ticket from before the connection loss must not survive resume");
        Act(room, "hold");
    }

    static void RefuseInvalidReceiptsAndRedirects()
    {
        foreach (var reply in new[]
        {
            Envelope(6, Receipt("mine", "complete")).ToString(Formatting.None),
            Envelope(6, Receipt("mine", "applied"), room: "other").ToString(Formatting.None),
            Envelope(6, Receipt("mine", "applied")).ToString(Formatting.None).Replace("\"status\":\"applied\"", "\"status\":\"applied\",\"status\":\"rejected\""),
        })
        {
            var room = Seated();
            Act(room, "push");
            Require(!room.Accept(200, "application/x-ndjson", Encoding.UTF8.GetBytes(reply + "\n"), 0) &&
                room.Receipt == null && room.LastUncertainOperation == RoomOperation.Action, "invalid action response must fail closed without a receipt");
        }
        var redirected = Seated();
        Act(redirected, "push");
        Require(!redirected.Accept(307, "application/x-ndjson", Encode(Envelope(6, Receipt("mine", "applied"))), 0) && redirected.View == null,
            "a redirect is not a valid command reply");
        var refused = Seated();
        Act(refused, "push");
        var error = Envelope(6, new JObject());
        error.Remove("result");
        error["error"] = "revoked";
        Reply(refused, error);
        Require(refused.LastCode == "revoked" && refused.Receipt == null && refused.View == null && refused.LastUncertainOperation == null,
            "a valid revoked refusal must remain distinct from unknown delivery");
    }

    static void ScopeAndEpochAreNotHints()
    {
        foreach (var suffix in new[] { "?token=secret", "#secret", "/other", "@other.test" })
        {
            try { _ = new RoomBinding(Origin + suffix, "p", "b", "r", "g", "1", 100); }
            catch (ArgumentException) { continue; }
            throw new Exception("accepted an origin containing a path, user info, query or fragment");
        }
        var room = Seated();
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(7, Event("projection", Holder(4))));
        Require(room.View == null && room.NeedsSnapshot && room.Begin(RoomOperation.Action, 0, "push") == null,
            "a delivery gap must clear the view until a snapshot closes it");
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(8, Holder(4)));
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(7, Event("projection", Holder(2))));
        Require((long?)room.View?["revision"] == 4, "stale delivery must never restore older control");
    }

    static void RejectAdmissionAndDefinitionMismatches()
    {
        var room = NewSession();
        Send(room, RoomOperation.Join, "expired");
        var refused = Envelope(1, new JObject());
        refused.Remove("epoch");
        refused.Remove("sequence");
        refused.Remove("result");
        refused["error"] = "expired";
        Reply(room, refused);
        Require(!room.IsJoined && room.MemberId == null && room.LastCode == "expired" && room.LastUncertainOperation == null,
            "an expired admission must not attach a member or pretend delivery was unknown");
        Send(room, RoomOperation.Join, "fresh");
        var wrongGame = Member(Spectator());
        wrongGame["definitionVersion"] = "1.0";
        Require(!room.Accept(200, "application/x-ndjson", Encode(Envelope(1, wrongGame)), 0) && room.MemberId == null,
            "a reply pinned to the wrong game definition must not attach a member");
        Send(room, RoomOperation.Join, "fresh");
        Reply(room, Envelope(1, Member(Spectator())));
        ObserveAndOffer(room);
        Send(room, RoomOperation.Claim, "offer-a");
        var substituted = Authority();
        substituted["seatId"] = "L";
        Require(!room.Accept(200, "application/x-ndjson", Encode(Envelope(4, substituted)), 0) && room.View == null,
            "claim success for a different seat is not a valid reply to this offer");
    }

    static void RenderedDecisionDoesNotRetarget()
    {
        var room = Seated();
        var previous = room.Decision;
        var other = Seated();
        Require(other.BeginAction(previous, "push", 0) == null, "a ticket from a different session must not match even an identical wire binding");
        Send(room, RoomOperation.Observe);
        Reply(room, Envelope(6, Holder()));
        Require(room.CanAct(previous, "push", 0), "an identical refresh must not invalidate a displayed choice");
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(7, Event("projection", Holder(4))));
        Require(room.BeginAction(previous, "push", 0) == null && room.BeginInput(previous, JValue.CreateNull(), 0) == null &&
            room.BeginRevoke(previous, 0) == null, "delayed callbacks cannot silently bind to the next decision");

        var withdrawn = room.Decision;
        Require(room.BeginRevoke(withdrawn, 0) != null, "withdraw the current generation");
        Reply(room, Envelope(8, new JObject { ["status"] = "vacant" }));
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(9, Spectator()));
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(10, Event("offer", Offer())));
        Send(room, RoomOperation.Claim, "offer-a");
        Reply(room, Envelope(11, Authority(3)));
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(12, Holder(4, 3)));
        Require(room.BeginRevoke(withdrawn, 0) == null && room.BeginAction(withdrawn, "push", 0) == null,
            "a callback cannot act for or withdraw a successor generation even when the decision revision matches");
        var data = Parse(Act(room, "push"))["data"]!;
        Require((long?)data["generation"] == 3 && (long?)data["revision"] == 4, "a fresh ticket should send under the replacement lease");
    }

    static void UntimedDecisionAcceptsAbsentPrivateObservation()
    {
        var room = Seated(new ObjectOnlyObservation());
        Send(room, RoomOperation.Observe);
        var untimed = Holder(4);
        untimed["private"] = JValue.CreateNull();
        untimed["deadlineMs"] = JValue.CreateNull();
        Reply(room, Envelope(6, untimed));
        Require(room.View?["private"]?.Type == JTokenType.Null && room.BeginAction(room.Decision, "push", 60000) != null,
            "an untimed holder with no private observation can still act");

        foreach (var invalid in new[]
        {
            new JObject { ["distanceToHome"] = 4, ["intent"] = new JObject { ["choice"] = "push", ["status"] = "rejected" } },
            new JObject { ["distanceToHome"] = 4, ["intent"] = null, ["unexpected"] = true },
        })
        {
            var other = Seated(new ObjectOnlyObservation());
            Send(other, RoomOperation.Poll);
            var projection = Holder();
            projection["private"] = invalid;
            Require(!other.Accept(200, "application/x-ndjson", Encode(Envelope(6, Event("projection", projection))), 0) &&
                other.View == null && other.Decision == null, "malformed private data must not refresh the board or controls");
        }
    }

    static void LostWithdrawalCanRecoverTheLiveSeat()
    {
        var room = Seated();
        var oldTicket = room.Decision;
        Require(room.BeginRevoke(oldTicket, 0) != null && room.Decision == null, "withdraw must immediately clear the rendered ticket");
        room.LoseConnection();
        Require(room.LastUncertainOperation == RoomOperation.Revoke, "lost withdrawal is not confirmation");
        Send(room, RoomOperation.Resume);
        Reply(room, Envelope(6, Member(Holder()), epoch: 2));
        Require(room.BeginRevoke(oldTicket, 0) == null && room.BeginRevoke(room.Decision, 0) != null,
            "a still-live lease may be withdrawn explicitly, only from the fresh view");
        Reply(room, Envelope(7, new JObject { ["status"] = "vacant" }, epoch: 2));
        Send(room, RoomOperation.Snapshot);
        Require(!room.Accept(200, "application/x-ndjson", Encode(Envelope(8, Holder(), epoch: 2)), 0) && room.Decision == null,
            "a confirmed withdrawal must permanently fence this generation");
    }

    static void StaleEventsDoNotReopenRevokedGenerations()
    {
        var room = Seated();
        var recorded = Event("intentRecorded", new JObject { ["submissionId"] = "mine", ["seatId"] = "R", ["turn"] = 3 });
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(6, recorded), Envelope(7, Event("projection", Spectator())));
        Require(room.Events == null && room.Decision == null, "an earlier directed event must not survive revocation in its delivery batch");
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(6, Event("outcome", Receipt("mine", "proposed"))));
        Require(room.IsJoined && room.Events == null, "stale events must not be applied or take down the current spectator view");
        Send(room, RoomOperation.Poll);
        Require(!room.Accept(200, "application/x-ndjson", Encode(Envelope(8, Event("projection", Holder()))), 0) && room.Decision == null,
            "a newer delivery sequence does not revive a previously fenced generation");

        var reconnecting = Seated();
        reconnecting.LoseConnection();
        Send(reconnecting, RoomOperation.Resume);
        Reply(reconnecting, Envelope(6, recorded, epoch: 2), Envelope(7, Member(Holder(4, 3)), epoch: 2));
        Require(reconnecting.Events == null, "resume must not publish catch-up private events for a different generation");
        Send(reconnecting, RoomOperation.Poll);
        Reply(reconnecting, Envelope(8, Event("intentRecorded", new JObject
        {
            ["submissionId"] = "replacement", ["seatId"] = "R", ["turn"] = 4,
        }), epoch: 2));
        Require((string?)reconnecting.Events?[0]?["value"]?["submissionId"] == "replacement",
            "the new authority can still receive its fresh directed event");
    }

    sealed class ObjectOnlyObservation : IRoomPayload
    {
        private readonly BeaconPayload schema = new();
        public bool Public(JToken value) => schema.Public(value);
        public bool Private(JToken value) => value is JObject && schema.Private(value);
        public bool Choice(JToken value) => schema.Choice(value);
        public bool Input(JToken value) => schema.Input(value);
        public bool Event(string name, JToken value) => schema.Event(name, value);
    }

    static void ObserveAndOffer(RoomSession room)
    {
        Send(room, RoomOperation.Observe);
        Reply(room, Envelope(2, Spectator()));
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(3, Event("offer", Offer())));
    }

    static RoomSession Seated(IRoomPayload? payload = null)
    {
        var room = new RoomSession(Bind(), payload ?? new BeaconPayload());
        Send(room, RoomOperation.Join, "once");
        Reply(room, Envelope(1, Member(Spectator())));
        ObserveAndOffer(room);
        Send(room, RoomOperation.Claim, "offer-a");
        Reply(room, Envelope(4, Authority()));
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(5, Holder()));
        return room;
    }

    static RoomRequest Send(RoomSession room, RoomOperation op, JToken? value = null) => room.Begin(op, 0, value) ?? throw new Exception($"{op} was not sent");
    static RoomRequest Act(RoomSession room, JToken choice) => room.BeginAction(room.Decision, choice, 0) ?? throw new Exception("live action refused");
    static JObject Parse(RoomRequest request) => JObject.Parse(request.Body!);
    static void Reply(RoomSession room, params JObject[] messages) => Require(room.Accept(200, "application/x-ndjson; charset=utf-8", Encode(messages), 0), "valid carrier reply rejected");
    static byte[] Encode(params JObject[] messages) => Encoding.UTF8.GetBytes(string.Join("\n", Array.ConvertAll(messages, m => m.ToString(Formatting.None))) + "\n");
    static void Require(bool condition, string message) { if (!condition) throw new Exception(message); }
    static JObject Envelope(long seq, JObject result, long epoch = 1, string room = "room") => new()
    {
        ["version"] = Version, ["scope"] = Scope(room), ["messageId"] = $"{epoch}/{seq}", ["sequence"] = seq,
        ["epoch"] = epoch, ["tick"] = 30 + seq, ["serverTimeMs"] = 2000, ["result"] = result,
    };
    static JObject Offer() => new() { ["offerId"] = "offer-a", ["seatId"] = "R", ["expiresAtMs"] = 5000 };
    static JObject Member(JObject projection, params JObject[] offers) => new()
    {
        ["gameId"] = "beacon", ["definitionVersion"] = "2.1", ["memberId"] = "member-a", ["projection"] = projection, ["offers"] = new JArray(offers),
    };
    static JObject Board() => new() { ["position"] = 4, ["turn"] = 3, ["resolvedTurn"] = 2, ["L"] = "Ada:1", ["R"] = "Cy:2", ["winner"] = null };
    static JObject Authority(long generation = 2) => new() { ["seatId"] = "R", ["generation"] = generation };
    static JObject Holder(long revision = 3, long generation = 2) => new()
    {
        ["public"] = Board(), ["private"] = new JObject { ["distanceToHome"] = 4, ["intent"] = null },
        ["choices"] = new JArray("push", "hold"), ["revision"] = revision, ["deadlineMs"] = 5000, ["authority"] = Authority(generation),
    };
    static JObject Spectator() => new()
    {
        ["public"] = Board(), ["private"] = null, ["choices"] = new JArray(), ["revision"] = 0, ["deadlineMs"] = null, ["authority"] = null,
    };
    static JObject Receipt(string id, string status) => new() { ["submissionId"] = id, ["status"] = status };
    static JObject Event(string name, JObject value) => new() { ["name"] = name, ["value"] = value };
}
