#nullable enable
using System;
using Newtonsoft.Json.Linq;

namespace Bagle.Room
{
    public sealed class RoomBinding
    {
        public Uri Origin { get; }
        public string ProjectId { get; }
        public string BuildId { get; }
        public string RoomId { get; }
        public string GameId { get; }
        public string DefinitionVersion { get; }
        public int MaxInputAgeMs { get; }

        public RoomBinding(string origin, string projectId, string buildId, string roomId, string gameId, string definitionVersion, int maxInputAgeMs)
        {
            var prefix = Uri.UriSchemeHttps + Uri.SchemeDelimiter;
            if (string.IsNullOrEmpty(origin) || !origin.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                !Uri.TryCreate(origin, UriKind.Absolute, out var parsed) || parsed.Host.Length == 0 || parsed.AbsolutePath != "/")
                throw new ArgumentException("An HTTPS origin without a path is required.");
            // Check the original text as well as the normalized Uri (it can hide dot-segments or empty delimiters).
            for (var i = prefix.Length; i < origin.Length; i++)
            {
                var c = origin[i];
                if (c == '@' || c == '?' || c == '#' || c == '%' || c == '\\' || char.IsWhiteSpace(c) || char.IsControl(c) || (c == '/' && i != origin.Length - 1))
                    throw new ArgumentException("HTTPS origin must not contain user info, path, query or fragment.");
            }
            if (string.IsNullOrEmpty(projectId) || string.IsNullOrEmpty(buildId) || string.IsNullOrEmpty(roomId) ||
                string.IsNullOrEmpty(gameId) || string.IsNullOrEmpty(definitionVersion) || maxInputAgeMs < 1 || maxInputAgeMs > 250)
                throw new ArgumentException("The exact room scope and game definition are required.");
            Origin = parsed;
            ProjectId = projectId;
            BuildId = buildId;
            RoomId = roomId;
            GameId = gameId;
            DefinitionVersion = definitionVersion;
            MaxInputAgeMs = maxInputAgeMs;
        }

        internal JObject Scope() => new JObject { ["projectId"] = ProjectId, ["buildId"] = BuildId, ["roomId"] = RoomId };
        internal bool MatchesScope(JToken? value) => RoomWire.Exact(value, "projectId", "buildId", "roomId") &&
            RoomWire.Text(value!["projectId"]) == ProjectId && RoomWire.Text(value["buildId"]) == BuildId && RoomWire.Text(value["roomId"]) == RoomId;
        internal bool Same(RoomBinding binding) => Origin.Equals(binding.Origin) && ProjectId == binding.ProjectId && BuildId == binding.BuildId &&
            RoomId == binding.RoomId && GameId == binding.GameId && DefinitionVersion == binding.DefinitionVersion && MaxInputAgeMs == binding.MaxInputAgeMs;
    }

    /// <summary>The pinned game definition's closed schemas. Validators must not mutate values or reenter the client.</summary>
    public interface IRoomPayload
    {
        bool Public(JToken value);
        bool Private(JToken value);
        bool Choice(JToken value);
        bool Input(JToken value);
        bool Event(string name, JToken value);
    }

    /// <summary>A session-issued ticket for the decision and seat displayed with a set of controls.</summary>
    public sealed class RoomDecision
    {
        public string SeatId { get; }
        public long Generation { get; }
        public long Revision { get; }
        public long? DeadlineMs { get; }

        internal RoomDecision(string seatId, long generation, long revision, long? deadlineMs)
        { SeatId = seatId; Generation = generation; Revision = revision; DeadlineMs = deadlineMs; }
    }

    public enum RoomOperation { Join, Resume, Observe, Poll, Snapshot, Claim, Revoke, Action, Input, Leave, Disconnect }

    public sealed class RoomRequest
    {
        public RoomOperation Operation { get; }
        public string Path { get; }
        public string Method { get; }
        public string? Body { get; }
        internal RoomRequest(RoomOperation operation, string path, string method, string? body = null)
        { Operation = operation; Path = path; Method = method; Body = body; }
    }
}
