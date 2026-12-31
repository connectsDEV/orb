#nullable enable
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
using UnityEngine;

namespace Bagle.Room
{
    /// <summary>Room v2 participant for the Unity main thread. Supply a scoped participant credential, never a host or game credential.</summary>
    [DisallowMultipleComponent]
    public sealed class RoomParticipant : MonoBehaviour
    {
        private const int PollIntervalMs = 125;
        private const int TimeoutMs = 5000;
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private RoomBinding? binding;
        private IRoomPayload? schema;
        private RoomSession? room;
        private string? credential;
        private Task<HttpsRoomCarrier.Reply?>? exchange;
        private CancellationTokenSource? cancellation;
        private RoomOperation inFlight;
        private long nextPoll;
        private bool observed, paused;

        public bool Joined => room?.IsJoined == true;
        public bool Connected => credential != null;
        public bool Busy => exchange != null;
        public long ViewVersion => room?.Change ?? 0;
        public string? MemberId => room?.MemberId;
        public RoomOperation? LastOperation => room?.LastOperation;
        public string? LastCode => room?.LastCode;
        public RoomOperation? LastUncertainOperation => room?.LastUncertainOperation;
        public JObject? Projection => room?.View;
        public RoomDecision? Decision => room?.Decision;
        public JObject? Receipt => room?.Receipt;
        public JArray? Events => room?.Events;
        public System.Collections.Generic.IReadOnlyList<JObject> Offers => room?.Offers(clock.ElapsedMilliseconds) ?? System.Array.Empty<JObject>();

        /// <summary>Each connect uses a fresh participant credential; an existing membership resumes without an admission.</summary>
        public bool Connect(RoomBinding target, IRoomPayload payload, string participantCredential, string? admission = null)
        {
            if (credential != null || Busy || !CanConnect || !HttpsRoomCarrier.IsCredential(participantCredential)) return false;
            if (binding == null || !binding.Same(target) || !ReferenceEquals(schema, payload))
            {
                if (MemberId != null) return false;
                binding = target;
                schema = payload;
                room = new RoomSession(target, payload);
            }
            credential = participantCredential;
            observed = false;
            nextPoll = 0;
            if (Send(MemberId == null ? RoomOperation.Join : RoomOperation.Resume, admission != null ? new JValue(admission) : null)) return true;
            credential = null;
            return false;
        }

        public bool CanAct(RoomDecision? decision, JToken choice) => CanConnect && room?.CanAct(decision, choice, clock.ElapsedMilliseconds) == true;
        public bool Act(RoomDecision? decision, JToken choice) => Send(RoomOperation.Action, choice, decision);
        public bool InputFrame(RoomDecision? decision, JToken value) => Send(RoomOperation.Input, value, decision);
        public bool Claim(string offerId) => Send(RoomOperation.Claim, new JValue(offerId));
        public bool Revoke(RoomDecision? decision) => Send(RoomOperation.Revoke, decision: decision);
        public bool Observe() => Send(RoomOperation.Observe);
        public bool Snapshot() => Send(RoomOperation.Snapshot);
        public bool Leave() => Send(RoomOperation.Leave);

        public void Disconnect()
        {
            if (!Send(RoomOperation.Disconnect)) StopTransport();
        }

        /// <summary>Forget local membership only. This does not revoke or leave the server room.</summary>
        public bool ForgetMembership()
        {
            if (Connected || Busy) return false;
            room = null;
            binding = null;
            schema = null;
            return true;
        }

        private bool CanConnect => isActiveAndEnabled && !paused && Application.isFocused;

        private bool Send(RoomOperation operation, JToken? value = null, RoomDecision? decision = null)
        {
            if (credential == null || Busy || !CanConnect || room == null) return false;
            var now = clock.ElapsedMilliseconds;
            var request = operation switch
            {
                RoomOperation.Action => room.BeginAction(decision, value!, now),
                RoomOperation.Input => room.BeginInput(decision, value!, now),
                RoomOperation.Revoke => room.BeginRevoke(decision, now),
                _ => room.Begin(operation, now, value),
            };
            if (request == null) return false;
            inFlight = operation;
            cancellation = new CancellationTokenSource(TimeoutMs);
            exchange = HttpsRoomCarrier.SendAsync(binding!, credential, request, cancellation.Token);
            return true;
        }

        private void Update()
        {
            if (exchange != null && exchange.IsCompleted)
            {
                var reply = exchange.GetAwaiter().GetResult();
                var operation = inFlight;
                exchange = null;
                cancellation!.Dispose();
                cancellation = null;
                var session = room!;
                if (reply == null || !session.Accept(reply.Status, reply.ContentType, reply.Body, clock.ElapsedMilliseconds))
                {
                    StopTransport();
                    return;
                }
                if (operation == RoomOperation.Observe && session.LastCode == "ok") observed = true;
                if (operation == RoomOperation.Leave && session.LastCode == "ok" && Send(RoomOperation.Disconnect)) return;
                if (!session.IsJoined) StopTransport();
                return;
            }
            if (!Joined || Busy || !CanConnect) return;
            var now = clock.ElapsedMilliseconds;
            // Give user input a chance between upkeep requests, including repeated server refusals.
            if (now < nextPoll) return;
            nextPoll = now + PollIntervalMs;
            if (!observed) Observe();
            else if (room!.NeedsSnapshot) Snapshot();
            else Send(RoomOperation.Poll);
        }

        private void StopTransport()
        {
            room?.LoseConnection();
            credential = null;
            exchange = null;
            cancellation?.Cancel();
            cancellation?.Dispose();
            cancellation = null;
            observed = false;
        }

        private void OnApplicationFocus(bool hasFocus) { if (!hasFocus) StopTransport(); }
        private void OnApplicationPause(bool isPaused) { paused = isPaused; if (isPaused) StopTransport(); }
        private void OnDisable() => StopTransport();
        private void OnDestroy() => StopTransport();
        private void OnApplicationQuit() => StopTransport();
    }
}
