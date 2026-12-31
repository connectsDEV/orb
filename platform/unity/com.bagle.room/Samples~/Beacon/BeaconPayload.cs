#nullable enable
using System;
using Newtonsoft.Json.Linq;

namespace Bagle.Room.Samples
{
    internal sealed class BeaconPayload : IRoomPayload
    {
        public bool Public(JToken value) => Exact(value, "turn", "resolvedTurn", "position", "L", "R", "winner") &&
            Int(value["turn"], 1, 15) && Int(value["resolvedTurn"], 0, 15) && Int(value["position"], 0, 8) &&
            String(value["L"], 64) && String(value["R"], 64) && (Null(value["winner"]) || Text(value["winner"]) is "L" or "R" or "tie");

        public bool Private(JToken value) => Null(value) || (Exact(value, "distanceToHome", "intent") && Int(value["distanceToHome"], 0, 8) &&
            (Null(value["intent"]) || (value["intent"] is JObject intent && Exact(intent, "submissionId", "choice", "status") &&
            String(intent["submissionId"], 256) && Choice(intent["choice"]!) && Text(intent["status"]) == "applied")));

        public bool Choice(JToken value) => Text(value) is "push" or "hold";
        public bool Input(JToken value) => Null(value);

        public bool Event(string name, JToken value) => name == "intentRecorded" && Exact(value, "submissionId", "seatId", "turn") &&
            String(value["submissionId"], 256) && (Text(value["seatId"]) is "L" or "R") && Int(value["turn"], 1, 15);

        private static bool Null(JToken? value) => value?.Type == JTokenType.Null;
        private static string? Text(JToken? value) => value?.Type == JTokenType.String ? (string?)value : null;
        private static bool String(JToken? value, int max) => Text(value) is string text && text.Length <= max;
        private static bool Int(JToken? value, int min, int max)
        {
            if (value?.Type != JTokenType.Integer && value?.Type != JTokenType.Float) return false;
            var number = (double)value!;
            return number >= min && number <= max && number == Math.Truncate(number);
        }
        private static bool Exact(JToken value, params string[] keys)
        {
            if (!(value is JObject obj) || obj.Count != keys.Length) return false;
            foreach (var key in keys) if (!obj.ContainsKey(key)) return false;
            return true;
        }
    }
}
