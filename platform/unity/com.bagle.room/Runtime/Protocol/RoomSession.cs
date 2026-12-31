#nullable enable
using System;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using static Bagle.Room.RoomWire;

namespace Bagle.Room
{
    /// <summary>Single-threaded Room v2 participant state. The carrier must return only the response to the outstanding request.</summary>
    public sealed class RoomSession
    {
        private readonly RoomBinding binding;
        private readonly IRoomPayload payload;
        private readonly Dictionary<string, JObject> offers = new Dictionary<string, JObject>(StringComparer.Ordinal);
        private RoomOperation? pending;
        private string? claimSeat, claimOffer;
        private long sentAt, epoch, sequence, tick, frame, serverAt, clockSample;
        private JObject? view, lastAuthority, attemptAuthority, receipt;
        private long attemptRevision;
        private JArray? events;
        private bool freshSnapshot;

        public RoomSession(RoomBinding binding, IRoomPayload payload)
        { this.binding = binding ?? throw new ArgumentNullException(nameof(binding)); this.payload = payload ?? throw new ArgumentNullException(nameof(payload)); }

        public string? MemberId { get; private set; }
        public bool IsJoined { get; private set; }
        public bool IsBusy => pending != null;
        public bool NeedsSnapshot { get; private set; }
        public RoomOperation? LastOperation { get; private set; }
        public string? LastCode { get; private set; }
        public RoomOperation? LastUncertainOperation { get; private set; }
        public long Change { get; private set; }
        public JObject? View => (JObject?)view?.DeepClone();
        public JObject? Receipt => Authority != null ? (JObject?)receipt?.DeepClone() : null;
        public JArray? Events => Authority != null ? (JArray?)events?.DeepClone() : null;
        private JToken? Authority => view?["authority"] is JObject authority ? authority : null;

        public IReadOnlyList<JObject> Offers(long now)
        {
            var available = new List<JObject>();
            foreach (var offer in offers.Values)
                if (Number(offer["expiresAtMs"]!) > EstimatedTime(now)) available.Add((JObject)offer.DeepClone());
            return available;
        }

        public bool CanAct(JToken choice, long now) => !IsBusy && IsJoined && Authority != null &&
            view!["deadlineMs"]!.Type != JTokenType.Null && EstimatedTime(now) < Number(view["deadlineMs"]!) &&
            !AlreadyAttempted() && ContainsChoice((JArray)view["choices"]!, choice);

        private bool AlreadyAttempted() => SameAuthority(Authority, attemptAuthority) && Number(view!["revision"]!) <= attemptRevision;
        private long EstimatedTime(long now) => serverAt + Math.Max(0, now - clockSample);

        public RoomRequest? Begin(RoomOperation operation, long now, JToken? value = null)
        {
            if (IsBusy || (NeedsSnapshot && operation == RoomOperation.Poll)) return null;
            var attaching = operation == RoomOperation.Join || operation == RoomOperation.Resume;
            if (attaching ? IsJoined : !IsJoined && operation != RoomOperation.Disconnect) return null;

            string? body = null, offeredSeat = null;
            var path = operation == RoomOperation.Poll ? "/events" : operation == RoomOperation.Disconnect ? "/disconnect" : "/command";
            if (path == "/command")
            {
                var data = new JObject();
                if (attaching)
                {
                    data["gameId"] = binding.GameId;
                    data["definitionVersion"] = binding.DefinitionVersion;
                    if (operation == RoomOperation.Resume)
                    {
                        if (MemberId == null) return null;
                        data["memberId"] = MemberId;
                        data["after"] = epoch == 0 || freshSnapshot ? JValue.CreateNull() : new JObject { ["epoch"] = epoch, ["sequence"] = sequence };
                    }
                    else
                    {
                        if (MemberId != null || !Id(value)) return null;
                        data["admission"] = value;
                    }
                }
                else if (operation == RoomOperation.Claim)
                {
                    if (!Id(value) || Authority != null || NeedsSnapshot || !offers.TryGetValue(Text(value)!, out var offer) ||
                        Number(offer["expiresAtMs"]!) <= EstimatedTime(now)) return null;
                    data["offerId"] = value;
                    offeredSeat = Text(offer["seatId"]);
                }
                else if (operation == RoomOperation.Action || operation == RoomOperation.Revoke || operation == RoomOperation.Input)
                {
                    if (Authority is not JObject authority) return null;
                    data = (JObject)authority.DeepClone();
                    if (operation == RoomOperation.Action)
                    {
                        if (value == null || !CanAct(value, now)) return null;
                        data["revision"] = view!["revision"];
                        data["key"] = Guid.NewGuid().ToString("N");
                        data["choice"] = value;
                    }
                    else if (operation == RoomOperation.Input)
                    {
                        if (epoch == 0 || frame > SafeInteger || now - clockSample >= binding.MaxInputAgeMs || value == null || !payload.Input(value)) return null;
                        data["epoch"] = epoch;
                        data["frame"] = frame;
                        data["sampleTick"] = tick;
                        data["value"] = value;
                    }
                }
                else if (operation != RoomOperation.Observe && operation != RoomOperation.Snapshot && operation != RoomOperation.Leave) return null;

                try { body = Encode(new JObject { ["version"] = RoomWire.Version, ["op"] = operation.ToString().ToLowerInvariant(), ["scope"] = binding.Scope(), ["data"] = data }); }
                catch (Exception error) when (IsDataError(error)) { return null; }
            }

            pending = operation;
            claimSeat = offeredSeat;
            claimOffer = offeredSeat == null ? null : Text(value);
            sentAt = now;
            events = null;
            if (operation == RoomOperation.Action)
            {
                attemptAuthority = (JObject)Authority!.DeepClone();
                attemptRevision = Number(view!["revision"]!);
                receipt = null;
            }
            else if (operation == RoomOperation.Input) frame++;
            else if (operation == RoomOperation.Revoke || operation == RoomOperation.Leave || operation == RoomOperation.Disconnect)
            {
                ClearView();
                receipt = null;
            }
            Change++;
            return new RoomRequest(operation, path, operation == RoomOperation.Poll ? "GET" : "POST", body);
        }

        public bool Accept(long status, string? contentType, byte[] body, long now)
        {
            if (pending is not RoomOperation operation) return false;
            try
            {
                if (operation == RoomOperation.Disconnect)
                {
                    Require(status == 204 && body.Length == 0);
                    pending = null;
                    LoseConnection();
                    SetStatus(operation, "ok");
                    return true;
                }
                Require(status == 200 || (status >= 400 && status <= 599));
                var semi = contentType?.IndexOf(';') ?? -1;
                var media = semi < 0 ? contentType : contentType!.Substring(0, semi);
                Require(string.Equals(media?.Trim(), "application/x-ndjson", StringComparison.OrdinalIgnoreCase));
                var messages = ReadBatch(body);
                foreach (var envelope in messages) CheckEnvelope(envelope);
                if (operation == RoomOperation.Poll)
                {
                    Require(status == 200);
                    foreach (var message in messages) CheckEvent(message);
                    foreach (var message in messages) if (!ConsumeEvent(message, now)) break;
                }
                else ProcessCommand(operation, status, messages, now);
                pending = null;
                claimSeat = claimOffer = null;
                return true;
            }
            catch (Exception error) when (IsDataError(error))
            {
                freshSnapshot = true;
                LoseConnection();
                return false;
            }
        }

        public void LoseConnection()
        {
            if (pending is RoomOperation operation)
            {
                if (operation != RoomOperation.Poll && operation != RoomOperation.Observe && operation != RoomOperation.Snapshot && operation != RoomOperation.Input)
                    LastUncertainOperation = operation;
                SetStatus(operation, "unavailable");
            }
            pending = null;
            claimSeat = claimOffer = null;
            IsJoined = false;
            NeedsSnapshot = false;
            ClearView();
        }

        private void ProcessCommand(RoomOperation operation, long status, List<JObject> messages, long now)
        {
            Require(messages.Count != 0);
            var reply = messages[messages.Count - 1];
            var attaching = operation == RoomOperation.Join || operation == RoomOperation.Resume;
            if (reply.ContainsKey("error"))
            {
                Require(messages.Count == 1);
                if (reply.ContainsKey("epoch"))
                {
                    Require(!attaching && Cursor(reply, "epoch") == epoch && Cursor(reply, "sequence") > sequence);
                    if (Cursor(reply, "sequence") == sequence + 1) Consume(reply);
                    else RequireSnapshot();
                }
                var code = Text(reply["error"])!;
                if (operation == RoomOperation.Action && code == "unavailable") LastUncertainOperation = operation;
                if (code == "revoked") receipt = null;
                if (code == "closed" || code == "forbidden" || !IsJoined)
                {
                    pending = null;
                    LoseConnection();
                }
                else if (operation == RoomOperation.Claim && code == "expired" && claimOffer != null)
                    offers.Remove(claimOffer);
                else if (code == "revoked" || code == "stale" || code == "unavailable" || operation == RoomOperation.Leave)
                    RequireSnapshot();
                SetStatus(operation, code);
                return;
            }
            Require(status == 200 && reply.ContainsKey("epoch"));
            var result = reply["result"]!;
            var nextEpoch = Cursor(reply, "epoch");
            var nextSequence = Cursor(reply, "sequence");
            Require(attaching ? nextEpoch > epoch && (epoch == 0 || nextSequence > sequence) : nextEpoch == epoch && nextSequence > sequence);
            if (attaching)
            {
                Require(Exact(result, "gameId", "definitionVersion", "memberId", "projection", "offers") &&
                    Text(result["gameId"]) == binding.GameId && Text(result["definitionVersion"]) == binding.DefinitionVersion && Id(result["memberId"]) &&
                    (operation != RoomOperation.Resume || Text(result["memberId"]) == MemberId) && result["offers"] is JArray);
                CheckProjection(result["projection"]!);
                var receivedOffers = (JArray)result["offers"]!;
                foreach (var offer in receivedOffers) Require(ValidOffer(offer));
                Require(operation == RoomOperation.Resume || (messages.Count == 1 && receivedOffers.Count == 0 && Null(result["projection"]!["authority"])));
                var first = nextSequence - messages.Count + 1;
                Require(first >= 1 && (epoch == 0 || first > sequence));
                for (var i = 0; i < messages.Count - 1; i++)
                {
                    CheckEvent(messages[i]);
                    Require(Cursor(messages[i], "epoch") == nextEpoch && Cursor(messages[i], "sequence") == first + i &&
                        Text(messages[i]["result"]!["name"]) != "projection");
                }
                Consume(reply);
                freshSnapshot = false;
                MemberId = Text(result["memberId"]);
                IsJoined = true;
                offers.Clear();
                SetProjection((JObject)result["projection"]!);
                for (var i = 0; i < messages.Count - 1; i++) ApplyEvent(messages[i], now);
                // The resume reply, not an earlier targeted event, has the final offer set.
                offers.Clear();
                foreach (JObject offer in receivedOffers) RememberOffer(offer, now);
            }
            else
            {
                Require(messages.Count == 1);
                if (operation == RoomOperation.Snapshot || operation == RoomOperation.Observe)
                {
                    CheckProjection(result);
                    Consume(reply);
                    SetProjection((JObject)result);
                }
                else
                {
                    Require(nextSequence == sequence + 1);
                    var valid = operation switch
                    {
                        RoomOperation.Claim => ValidAuthority(result) && Text(result["seatId"]) == claimSeat,
                        RoomOperation.Action => ValidReceipt(result),
                        RoomOperation.Revoke => Exact(result, "status") && (Text(result["status"]) is "vacant" or "draining"),
                        RoomOperation.Input or RoomOperation.Leave => Exact(result),
                        _ => false,
                    };
                    Require(valid);
                    Consume(reply);
                    if (operation == RoomOperation.Action) receipt = (JObject)result;
                    else if (operation == RoomOperation.Claim || operation == RoomOperation.Revoke) RequireSnapshot();
                    else if (operation == RoomOperation.Leave)
                    {
                        MemberId = null;
                        lastAuthority = attemptAuthority = null;
                        epoch = sequence = serverAt = 0;
                        pending = null;
                        LoseConnection();
                    }
                }
            }
            SetStatus(operation, operation == RoomOperation.Revoke ? Text(result["status"])! : "ok");
        }

        private void CheckEnvelope(JObject value)
        {
            var error = value.ContainsKey("error");
            var scoped = value.ContainsKey("scope");
            var sequenced = value.ContainsKey("epoch") || value.ContainsKey("sequence");
            Require(value.Count == 5 + (scoped ? 1 : 0) + (sequenced ? 2 : 0) && Text(value["version"]) == RoomWire.Version &&
                Id(value["messageId"]) && Integer(value["tick"]) && Integer(value["serverTimeMs"]) &&
                (error ? !value.ContainsKey("result") && ValidError(Text(value["error"])) : scoped && value.ContainsKey("result")) &&
                (!scoped || binding.MatchesScope(value["scope"])) && (!sequenced || scoped && Integer(value["epoch"], 1) && Integer(value["sequence"], 1)));
        }

        private void CheckProjection(JToken value)
        {
            Require(Exact(value, "public", "private", "choices", "revision", "deadlineMs", "authority") &&
                Integer(value["revision"]) && (Null(value["deadlineMs"]) || Integer(value["deadlineMs"])) && value["choices"] is JArray &&
                (Null(value["authority"]) || ValidAuthority(value["authority"])) && payload.Public(value["public"]!));
            var choices = (JArray)value["choices"]!;
            if (Null(value["authority"])) Require(Null(value["private"]) && choices.Count == 0 && Null(value["deadlineMs"]));
            else
            {
                Require(payload.Private(value["private"]!));
                foreach (var choice in choices) Require(payload.Choice(choice));
            }
        }

        private void CheckEvent(JObject envelope)
        {
            var item = envelope["result"];
            Require(envelope.ContainsKey("epoch") && Exact(item, "name", "value") && Id(item!["name"]));
            var value = item!["value"]!;
            switch (Text(item["name"]))
            {
                case "projection": CheckProjection(value); break;
                case "offer": Require(ValidOffer(value)); break;
                case "outcome": Require(ValidReceipt(value) && Text(value["status"]) != "proposed"); break;
                default: Require(payload.Event(Text(item["name"])!, value)); break;
            }
        }

        private bool ConsumeEvent(JObject envelope, long now)
        {
            var nextEpoch = Cursor(envelope, "epoch");
            var nextSequence = Cursor(envelope, "sequence");
            if (nextEpoch < epoch || (nextEpoch == epoch && nextSequence <= sequence)) return true;
            Require(nextEpoch == epoch);
            if (nextSequence != sequence + 1) { RequireSnapshot(); return false; }
            Consume(envelope);
            ApplyEvent(envelope, now);
            return true;
        }

        private void ApplyEvent(JObject envelope, long now)
        {
            var item = (JObject)envelope["result"]!;
            var value = item["value"]!;
            switch (Text(item["name"]))
            {
                case "projection": SetProjection((JObject)value); break;
                case "offer": RememberOffer((JObject)value, now); break;
                case "outcome":
                    if (Authority != null && receipt != null && Text(value["submissionId"]) == Text(receipt["submissionId"]))
                    {
                        var old = Text(receipt["status"]);
                        Require(old == "proposed" || old == Text(value["status"]));
                        receipt = (JObject)value;
                        Change++;
                    }
                    break;
                default:
                    if (Authority != null) { (events ??= new JArray()).Add(item); Change++; }
                    break;
            }
        }

        private void SetProjection(JObject projection)
        {
            var next = projection["authority"] as JObject;
            if (!SameAuthority(lastAuthority, next))
            {
                lastAuthority = next;
                receipt = null;
                frame = 0;
                events = null;
                if (!SameAuthority(attemptAuthority, next)) attemptAuthority = null;
            }
            view = projection;
            NeedsSnapshot = false;
            Change++;
        }

        private void RememberOffer(JObject offer, long now)
        {
            var time = EstimatedTime(now);
            List<string>? expired = null;
            foreach (var pair in offers) if (Number(pair.Value["expiresAtMs"]!) <= time) (expired ??= new List<string>()).Add(pair.Key);
            if (expired != null) foreach (var id in expired) offers.Remove(id);
            if (Number(offer["expiresAtMs"]!) > time) offers[Text(offer["offerId"])!] = offer;
            Change++;
        }

        private void Consume(JObject reply)
        {
            var next = Cursor(reply, "epoch");
            if (next != epoch) frame = 0;
            epoch = next;
            sequence = Cursor(reply, "sequence");
            tick = Cursor(reply, "tick");
            // Charge the entire exchange to the sample's age; never extend a deadline on a delayed packet.
            var sampled = Cursor(reply, "serverTimeMs");
            if (sampled >= serverAt) { serverAt = sampled; clockSample = sentAt; }
        }

        private void RequireSnapshot() { NeedsSnapshot = true; ClearView(); }
        private void ClearView() { view = null; offers.Clear(); events = null; Change++; }
        private void SetStatus(RoomOperation operation, string code) { LastOperation = operation; LastCode = code; Change++; }
        private static long Cursor(JObject reply, string field) => Number(reply[field]!);
        private static bool ContainsChoice(JArray choices, JToken value)
        { foreach (var choice in choices) if (JToken.DeepEquals(choice, value)) return true; return false; }
        private static bool SameAuthority(JToken? a, JToken? b) => a == null ? b == null : b != null &&
            Text(a["seatId"]) == Text(b["seatId"]) && Number(a["generation"]!) == Number(b["generation"]!);
        private static bool ValidAuthority(JToken? a) => Exact(a, "seatId", "generation") && Id(a!["seatId"]) && Integer(a["generation"], 1);
        private static bool ValidOffer(JToken a) => Exact(a, "offerId", "seatId", "expiresAtMs") && Id(a["offerId"]) && Id(a["seatId"]) && Integer(a["expiresAtMs"]);
        private static bool ValidReceipt(JToken a) => Exact(a, "submissionId", "status") && Id(a["submissionId"]) && (Text(a["status"]) is "proposed" or "applied" or "rejected");
        private static bool ValidError(string? code) => code is "malformed" or "unsupported_version" or "unsupported_game" or "forbidden" or "expired" or "revoked" or
            "stale" or "conflict" or "unavailable" or "pending_effect" or "illegal_choice" or "already_acted" or "closed";
        private static bool IsDataError(Exception error) => error is FormatException or JsonException or DecoderFallbackException or EncoderFallbackException or RegexMatchTimeoutException;
    }
}
