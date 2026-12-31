#nullable enable
using System;
using Newtonsoft.Json.Linq;
using UnityEngine;

namespace Bagle.Room.Samples
{
    [RequireComponent(typeof(RoomParticipant))]
    [DisallowMultipleComponent]
    public sealed class BeaconPlayer : MonoBehaviour
    {
        private readonly BeaconPayload payload = new BeaconPayload();
        private readonly JValue push = new JValue("push"), hold = new JValue("hold");
        private RoomParticipant participant = null!;
        private string origin = "", roomId = "", credential = "", admission = "";
        private string localNotice = "Enter the approved room and participant details.";
        private long displayedVersion = -1;
        private JObject? view, receipt;
        private RoomDecision? layoutDecision, renderedDecision, mouseDecision, keyboardDecision;
        private bool keyboardHeld;
        private Vector2 scroll;

        private void Awake() => participant = GetComponent<RoomParticipant>();
        private void OnDisable()
        {
            ClearPresentation();
            if (participant != null) participant.Disconnect();
        }
        private void OnApplicationFocus(bool hasFocus) { if (!hasFocus) ClearPresentation(); }
        private void OnApplicationPause(bool paused) { if (paused) ClearPresentation(); }
        private void ClearFields() { credential = ""; admission = ""; }

        private void ClearPresentation()
        {
            ClearFields();
            displayedVersion = -1;
            view = receipt = null;
            layoutDecision = renderedDecision = mouseDecision = keyboardDecision = null;
            keyboardHeld = false;
        }

        private void OnGUI()
        {
            if (participant == null) return;
            var input = Event.current;
            var phase = input.type; // GUILayout can change the event to Used.
            var primary = input.button == 0;
            var activation = input.keyCode is KeyCode.Space or KeyCode.Return or KeyCode.KeypadEnter;
            var version = participant.ViewVersion;
            if (phase == EventType.Layout && version != displayedVersion)
            {
                displayedVersion = version;
                view = participant.Projection;
                receipt = participant.Receipt;
                layoutDecision = participant.Decision;
            }
            // Keep the ticket the player saw when the gesture began, even across a later repaint.
            if (phase == EventType.MouseDown && primary) mouseDecision = renderedDecision;
            if (phase == EventType.KeyDown && activation && !keyboardHeld)
            {
                keyboardDecision = renderedDecision;
                keyboardHeld = true;
            }
            var invoked = phase == EventType.MouseUp && primary ? mouseDecision :
                (phase == EventType.KeyDown || phase == EventType.KeyUp) && activation ? keyboardDecision : null;

            GUILayout.BeginArea(new Rect(12, 12, Math.Max(1, Math.Min(780, Screen.width - 24)), Math.Max(1, Screen.height - 24)), GUI.skin.box);
            scroll = GUILayout.BeginScrollView(scroll);
            GUILayout.Label("Beacon · Room v2", GUI.skin.box);
            var canEditBinding = !participant.Connected && participant.MemberId == null;
            origin = Field("Room HTTPS origin", origin, canEditBinding);
            roomId = Field("Room ID", roomId, canEditBinding);
            GUILayout.Label("Beacon build: beacon-example / beacon-2.1");
            credential = Field("Fresh participant credential", credential, !participant.Connected, secret: true);
            if (participant.MemberId == null) admission = Field("Single-use first admission", admission, !participant.Connected, secret: true);
            GUILayout.BeginHorizontal();
            if (Button(participant.MemberId == null ? "Join as spectator" : "Reconnect", !participant.Connected)) Connect();
            if (Button("Disconnect", participant.Connected)) { participant.Disconnect(); localNotice = "Disconnected locally. Reconnect with a fresh credential; no action is resent."; }
            if (Button("Leave room", participant.Joined && !participant.Busy)) Sent(participant.Leave());
            if (Button("Forget local membership", !participant.Connected && participant.MemberId != null) && participant.ForgetMembership())
            {
                displayedVersion = -1;
                localNotice = "Local membership forgotten, not revoked on the server. A new admission is required.";
            }
            GUILayout.EndHorizontal();

            GUILayout.Label(localNotice);
            if (participant.LastOperation is RoomOperation operation) GUILayout.Label($"Room: {operation} · {participant.LastCode}");
            if (participant.LastUncertainOperation is RoomOperation uncertain)
                GUILayout.Label($"Earlier {uncertain} delivery may be unknown. No command is resent.");
            DrawBoard();
            if (participant.Joined)
                foreach (var offer in participant.Offers)
                    if (Button($"Claim offered {offer["seatId"]} seat", !participant.Busy)) Sent(participant.Claim((string?)offer["offerId"] ?? ""));
            GUILayout.BeginHorizontal();
            if (Button("Push", participant.CanAct(layoutDecision, push))) Sent(participant.Act(invoked, push));
            if (Button("Hold", participant.CanAct(layoutDecision, hold))) Sent(participant.Act(invoked, hold));
            if (Button("Withdraw seat authority", participant.Joined && !participant.Busy && layoutDecision != null &&
                ReferenceEquals(layoutDecision, participant.Decision))) Sent(participant.Revoke(invoked));
            GUILayout.EndHorizontal();
            GUILayout.EndScrollView();
            GUILayout.EndArea();

            if (phase == EventType.Repaint) renderedDecision = layoutDecision;
            if (phase == EventType.MouseUp && primary) mouseDecision = null;
            if (phase == EventType.KeyUp && activation) { keyboardDecision = null; keyboardHeld = false; }
        }

        private void DrawBoard()
        {
            if (view?["public"] is not JObject board)
            {
                GUILayout.Label("Board unavailable · no seat controls");
                return;
            }
            var position = (int)board["position"]!;
            GUILayout.BeginHorizontal();
            for (var cell = 0; cell < 9; cell++)
                GUILayout.Box(cell == position ? $"[{cell}]\nBEACON" : $"[{cell}]", GUILayout.ExpandWidth(true), GUILayout.Height(46));
            GUILayout.EndHorizontal();
            GUILayout.Label($"Cell {position}   Turn {board["turn"]}   Last resolved {board["resolvedTurn"]}");
            GUILayout.Label($"L: {board["L"]}    R: {board["R"]}    Winner: {(string?)board["winner"] ?? "—"}");
            if (view["authority"] is JObject authority)
            {
                GUILayout.Label($"Your seat: {authority["seatId"]} · generation {authority["generation"]}");
                if (view["private"] is JObject own && own["intent"] is JObject intent)
                    GUILayout.Label($"Your intent: {intent["choice"]} ({intent["status"]})");
                if (receipt != null) GUILayout.Label($"Your last action receipt: {receipt["status"]} · only the resolved board shows movement");
            }
            else GUILayout.Label("Spectating · no seat authority");
        }

        private void Connect()
        {
            try
            {
                var binding = new RoomBinding(origin, "beacon-example", "beacon-2.1", roomId, "beacon", "2.1", 100);
                localNotice = participant.Connect(binding, payload, credential, admission) ? "Opening Room v2 membership." :
                    "Not sent. Check focus, the room binding and fresh participant details.";
                displayedVersion = -1;
            }
            catch (ArgumentException) { localNotice = "Not sent. Enter a plain HTTPS origin and exact room ID."; }
            finally { ClearFields(); }
        }

        private void Sent(bool accepted) => localNotice = accepted ? "Command sent. Await the Room reply." : "Not sent. The seat, choice, deadline or connection is no longer current.";

        private static string Field(string label, string value, bool enabled, bool secret = false)
        {
            GUILayout.Label(label);
            var previous = GUI.enabled;
            GUI.enabled = previous && enabled;
            var result = secret ? GUILayout.PasswordField(value, '*', 4096) : GUILayout.TextField(value, 1024);
            GUI.enabled = previous;
            return result;
        }

        private static bool Button(string label, bool enabled)
        {
            var previous = GUI.enabled;
            GUI.enabled = previous && enabled;
            var clicked = GUILayout.Button(label);
            GUI.enabled = previous;
            return clicked;
        }
    }
}
