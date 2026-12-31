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
        Console.WriteLine("6 offline Room v2 participant scenarios passed.");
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
        var action = Parse(Send(room, RoomOperation.Action, "push"))["data"]!;
        Require((string?)action["seatId"] == "R" && (long?)action["generation"] == 2 && (long?)action["revision"] == 3 && (string?)action["choice"] == "push",
            "action must use the server's current authority and revision");
        Reply(room, Envelope(6, Receipt("mine", "proposed")));
        Require((string?)room.Receipt?["status"] == "proposed" && room.Begin(RoomOperation.Action, 0, "hold") == null,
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
        Require(room.Begin(RoomOperation.Input, 100, JValue.CreateNull()) == null, "input expires exactly at the maximum sample age");
        Require(room.Begin(RoomOperation.Action, 3000, "push") == null, "the projected deadline is exclusive");
        var frame = Parse(Send(room, RoomOperation.Input, JValue.CreateNull()))["data"]!;
        Require((long?)frame["epoch"] == 1 && (long?)frame["frame"] == 0 && (long?)frame["sampleTick"] == 35 && (long?)frame["generation"] == 2,
            "input must use the issued server tick and lease epoch");
        Reply(room, Envelope(6, new JObject()));
        Send(room, RoomOperation.Revoke);
        Require(room.View == null && room.Receipt == null, "withdrawal must synchronously fence the local view");
        Reply(room, Envelope(7, new JObject { ["status"] = "draining" }));
        Send(room, RoomOperation.Snapshot);
        Reply(room, Envelope(8, Spectator()));
        Require(room.View?["private"]?.Type == JTokenType.Null && room.Begin(RoomOperation.Action, 0, "push") == null,
            "revoked participant must be a spectator with no private state or sendable action");
    }

    static void ResumeDoesNotResendAnUncertainAction()
    {
        var room = Seated();
        Send(room, RoomOperation.Action, "push");
        room.LoseConnection();
        Require(room.View == null && room.LastUncertainOperation == RoomOperation.Action, "lost reply must not be misreported as a rejection");
        var resume = Parse(Send(room, RoomOperation.Resume))["data"]!;
        Require((string?)resume["memberId"] == "member-a" && (long?)resume["after"]?["sequence"] == 5, "resume must carry the last consumed cursor, not a new decision");
        Reply(room, Envelope(7, Member(Holder()), epoch: 2));
        Require(room.Begin(RoomOperation.Action, 0, "push") == null, "the same decision must stay disabled after uncertain delivery");
        Send(room, RoomOperation.Observe);
        Reply(room, Envelope(8, Holder(4), epoch: 2));
        Require(room.Begin(RoomOperation.Action, 0, "hold") != null, "a new revision may take fresh user input");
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
            Send(room, RoomOperation.Action, "push");
            Require(!room.Accept(200, "application/x-ndjson", Encoding.UTF8.GetBytes(reply + "\n"), 0) &&
                room.Receipt == null && room.LastUncertainOperation == RoomOperation.Action, "invalid action response must fail closed without a receipt");
        }
        var redirected = Seated();
        Send(redirected, RoomOperation.Action, "push");
        Require(!redirected.Accept(307, "application/x-ndjson", Encode(Envelope(6, Receipt("mine", "applied"))), 0) && redirected.View == null,
            "a redirect is not a valid command reply");
        var refused = Seated();
        Send(refused, RoomOperation.Action, "push");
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

    static void ObserveAndOffer(RoomSession room)
    {
        Send(room, RoomOperation.Observe);
        Reply(room, Envelope(2, Spectator()));
        Send(room, RoomOperation.Poll);
        Reply(room, Envelope(3, Event("offer", Offer())));
    }

    static RoomSession Seated()
    {
        var room = NewSession();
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
    static JObject Authority() => new() { ["seatId"] = "R", ["generation"] = 2 };
    static JObject Holder(long revision = 3) => new()
    {
        ["public"] = Board(), ["private"] = new JObject { ["distanceToHome"] = 4, ["intent"] = null },
        ["choices"] = new JArray("push", "hold"), ["revision"] = revision, ["deadlineMs"] = 5000, ["authority"] = Authority(),
    };
    static JObject Spectator() => new()
    {
        ["public"] = Board(), ["private"] = null, ["choices"] = new JArray(), ["revision"] = 0, ["deadlineMs"] = null, ["authority"] = null,
    };
    static JObject Receipt(string id, string status) => new() { ["submissionId"] = id, ["status"] = status };
    static JObject Event(string name, JObject value) => new() { ["name"] = name, ["value"] = value };
}
