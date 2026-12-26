using System.Security.Cryptography;
using System.Text.Json;
using static Bagle.Crews.CrewFiles;

namespace Bagle.Crews;

internal static class CrewReception
{
    private const string SupportedTarget = "win-x64";
    private sealed record Need(string Slot, string Kind, Preference Preference, string? CompanionId);

    public static void Open(string link, string bundle, string trustFile, string? localFile, string? grantsFile,
        string? acceptance, string? lobbyFile, string host, TextWriter output)
    {
        Check(host == SupportedTarget, $"Unsupported host {host}; crew reception requires Windows x64 ({SupportedTarget}).");
        var crewDigest = LinkDigest(link);
        var crew = Crew(Path.Combine(bundle, "crew.json"));
        Check(CrewDigest(crew) == crewDigest, "Crew link does not match the local preset revision.");
        var companions = crew.Cast.Select(entry => ResolveCastCompanion(bundle, entry)).ToArray();
        var needs = Requirements(crew.Game, companions).ToArray();

        var trust = Read(trustFile, Json.Trust);
        Version(trust.Version);
        Digest(trust.Frozen);
        foreach (var pin in trust.Approved)
        {
            Check(pin is not null, "Missing approved artifact.");
            Validate(pin!);
        }
        var frozen = Read(Path.Combine(bundle, "crew.lock.json"), Json.CrewLock);
        Check(LockDigest(frozen) == trust.Frozen, "Frozen crew lock is not approved for this trust profile.");
        var baseline = Resolve(frozen, needs, crewDigest);
        var local = localFile is not null;
        var profile = localFile is null ? frozen : Read(localFile, Json.CrewLock);
        var profileDigest = local ? LockDigest(profile) : trust.Frozen;
        Check(!local || profileDigest != trust.Frozen, "The local override must differ from the frozen lock.");
        var selections = local ? Resolve(profile, needs, crewDigest) : baseline;
        Check(frozen.OnInterruption == "pause" || profile.OnInterruption == "idle",
            "The local profile cannot assume the game can pause.");
        VerifyArtifacts(Path.GetDirectoryName(Path.GetFullPath(trustFile))!, selections.Values, trust.Approved);
        var missingGrants = MissingGrants(grantsFile, profileDigest, selections);

        var kind = local ? "local override" : "frozen";
        output.WriteLine($"{crew.Title} — {kind} profile for {profile.Target}");
        output.WriteLine($"Crew {crewDigest}; lock {profileDigest}; policy {profile.Policy}.");
        output.WriteLine($"{crew.Game.Id} / {crew.Game.Mode} / {crew.Game.Map}; {crew.Game.Seats} seats; private.");
        output.WriteLine("Seat 1: human (you)");
        for (var i = 0; i < companions.Length; i++)
        {
            var companion = companions[i];
            var persona = companion.Persona;
            output.WriteLine($"Seat {i + 2}: AI {persona.Name} [{companion.Id}; {crew.Cast[i].Digest}]");
            output.WriteLine($"  Voice: {persona.Voice} | Trust: {persona.Trust} | Risk: {persona.Risk}");
        }
        foreach (var need in needs)
        {
            var optionality = need.Preference.Required ? "required" : "optional";
            var requested = need.Preference.Revision is { } revision ? $"{need.Preference.Id}@{revision}" : need.Preference.Id;
            var selected = selections[need.Slot];
            output.WriteLine($"{need.Slot}: requested {requested} ({optionality}); {Describe(selected)}.");
            if (local && !Same(baseline[need.Slot], selected))
                output.WriteLine($"  Local change (was {Describe(baseline[need.Slot])}).");
            if (!Matches(need.Preference, selected.Pin))
                output.WriteLine("  Accepting this review consents to the replacement or omission; no automatic fallback.");
        }
        output.WriteLine(profile.OnInterruption == "idle"
            ? "On inference interruption: leave affected AI seats idle; no automatic model switch."
            : "On inference interruption: pause for a player choice; no automatic model switch.");
        if (local && frozen.OnInterruption != profile.OnInterruption)
            output.WriteLine($"  Local change (interruption policy was {frozen.OnInterruption}).");
        output.WriteLine(crew.Campaign is null ? "No campaign reference."
            : $"Campaign reference: {crew.Campaign}. This is not sponsor eligibility or spending authority.");
        if (local)
            output.WriteLine("Local override: not the frozen judge setup; no inherited sponsor eligibility or permission.");
        output.WriteLine("No installation, process execution, game launch, network access, sign-in, or payment.");
        if (missingGrants.Length != 0)
            output.WriteLine($"Needs separate revocable local grants for: {string.Join(", ", missingGrants)}.");
        var review = Hash(System.Text.Encoding.UTF8.GetBytes($"bagle:{kind}:v1:{profileDigest}"));
        output.WriteLine($"Review ID: {review}");
        if (acceptance is null)
        {
            output.WriteLine("Preview only. To open a fresh lobby, review the choices and rerun with --accept <review-id>.");
            return;
        }
        Check(acceptance == review, "Setup changed or review ID did not match; review this setup before accepting.");
        Check(missingGrants.Length == 0, "Cannot open without exact, profile-specific local grants.");
        var roster = new LobbySeat[crew.Game.Seats];
        roster[0] = new(1, "human", null);
        for (var i = 0; i < crew.Cast.Length; i++)
            roster[i + 1] = new(i + 2, "ai", crew.Cast[i]);
        var lobby = new PrivateLobby(1, Guid.NewGuid(), "private", kind, crewDigest, profileDigest, crew.Game,
            profile.OnInterruption, roster, crew.Campaign, false);
        if (lobbyFile is not null)
            Create(lobbyFile, lobby, Json.PrivateLobby);
        output.WriteLine("Opened a fresh private Bagle lobby (not a game lobby).");
        output.WriteLine(JsonSerializer.Serialize(lobby, Json.PrivateLobby));
    }

    private static IEnumerable<Need> Requirements(GameSetup game, CompanionPreset[] companions)
    {
        yield return new("harness", "harness", new(game.Harness, null, true), null);
        foreach (var companion in companions)
        {
            yield return new($"{companion.Id}/runtime", "runtime", companion.Runtime, companion.Id);
            yield return new($"{companion.Id}/model", "model", companion.Model, companion.Id);
            foreach (var skill in companion.Skills)
                yield return new($"{companion.Id}/skill/{skill.Id}", "skill", skill, companion.Id);
            foreach (var tool in companion.Tools)
                yield return new($"{companion.Id}/tool/{tool.Id}", "tool", tool, companion.Id);
        }
    }

    private static Dictionary<string, Selection> Resolve(CrewLock profile, Need[] needs, string crew)
    {
        Version(profile.Version);
        Check(profile.Policy == 1, "Unsupported crew lock policy.");
        Check(profile.Crew == crew, "Lock does not name this crew revision.");
        Check(profile.Target == SupportedTarget, $"Unsupported target {profile.Target}; this receiver is {SupportedTarget}.");
        Check(profile.OnInterruption is "idle" or "pause", "Choose how AI seats respond on inference interruption.");
        Check(profile.Selections.Length == needs.Length, "Lock must cover every requirement and explicit omission.");
        var selections = new Dictionary<string, Selection>(StringComparer.Ordinal);
        foreach (var selection in profile.Selections)
        {
            Check(selection is not null, "Missing lock selection.");
            Check(selections.TryAdd(selection!.Slot, selection), "Duplicate lock selection.");
        }
        foreach (var need in needs)
        {
            if (!selections.TryGetValue(need.Slot, out var selected))
                throw new InvalidDataException($"Missing selection for {need.Slot}.");
            if (need.Preference.Required)
                Check(Matches(need.Preference, selected.Pin), $"Required preference unavailable or changed: {need.Slot}.");
            Validate(selected.Scope);
            if (selected.Pin is { } pin)
            {
                Validate(pin);
                Check(pin.Kind == need.Kind && pin.Target == profile.Target, $"Wrong artifact kind or target for {need.Slot}.");
            }
            else
                Check(selected.Scope.IsEmpty(), $"An omission cannot carry capability scope: {need.Slot}.");
            if (selected.Scope.Tools.Length != 0)
            {
                var toolPrefix = need.CompanionId is { } id ? id + "/tool/" : null;
                foreach (var tool in selected.Scope.Tools)
                    Check(toolPrefix is not null && selections.Values.Any(s => s.Slot.StartsWith(toolPrefix, StringComparison.Ordinal)
                        && s.Pin?.Id == tool), $"Capability references an unpinned tool at {need.Slot}: {tool}.");
            }
        }
        return selections;
    }

    private static bool Matches(Preference preference, Pin? pin) => pin is not null && pin.Id == preference.Id
        && (preference.Revision is null || preference.Revision == pin.Revision);

    private static void VerifyArtifacts(string localRoot, IEnumerable<Selection> selections, Pin[] approved)
    {
        var allow = approved.ToHashSet();
        var verified = new HashSet<string>(StringComparer.Ordinal);
        foreach (var selection in selections)
        {
            if (selection.Pin is not { } pin)
                continue;
            Check(allow.Contains(pin), $"Unapproved origin or artifact identity for {selection.Slot}.");
            if (!verified.Add(pin.Digest))
                continue;
            var path = Path.Combine(localRoot, "artifacts", pin.Digest + ".bin");
            Check(File.Exists(path), $"Unavailable local {selection.Slot}: {pin.Id}. Required items block opening; "
                + "optional items need an explicit choice in a local profile.");
            using var file = File.OpenRead(path);
            Check(Convert.ToHexStringLower(SHA256.HashData(file)) == pin.Digest, $"Altered local artifact bytes: {selection.Slot}.");
        }
    }

    private static string[] MissingGrants(string? grantsFile, string profile, Dictionary<string, Selection> selections)
    {
        var granted = new HashSet<string>(StringComparer.Ordinal);
        if (grantsFile is not null)
        {
            var grants = Read(grantsFile, Json.Grants);
            Version(grants.Version);
            Check(grants.Profile == profile, "Local grants are for a different profile; capability changes require fresh grants.");
            foreach (var grant in grants.Capabilities)
            {
                Check(grant is not null, "Missing local grant.");
                Validate(grant!.Scope);
                Check(granted.Add(grant.Slot) && selections.TryGetValue(grant.Slot, out var selection)
                    && !grant.Scope.IsEmpty() && grant.Scope.Matches(selection.Scope),
                    "Local grant must match the exact reviewed capability scope.");
            }
        }
        return selections.Values.Where(s => !s.Scope.IsEmpty() && !granted.Contains(s.Slot)).Select(s => s.Slot).ToArray();
    }

    private static bool Same(Selection left, Selection right) => left.Pin == right.Pin && left.Scope.Matches(right.Scope);

    private static string Describe(Selection choice)
    {
        if (choice.Pin is not { } pin)
            return "omitted";
        var scope = choice.Scope;
        return $"selected {pin.Id}@{pin.Revision} from {pin.Source}, SHA-256 {pin.Digest}; "
            + $"tools [{string.Join(", ", scope.Tools)}], destinations [{string.Join(", ", scope.Destinations)}], "
            + $"data [{string.Join(", ", scope.Data)}]";
    }
}
