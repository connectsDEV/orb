using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Bagle.Crews;

namespace Bagle.Crews.Tests;

public sealed class CrewCommandTests : IDisposable
{
    private readonly string directory = Directory.CreateTempSubdirectory("bagle-crew-").FullName;

    public CrewCommandTests()
    {
        var example = Path.Combine(AppContext.BaseDirectory, "crew");
        foreach (var file in Directory.EnumerateFiles(example, "*", SearchOption.AllDirectories))
        {
            var destination = Path.Combine(directory, Path.GetRelativePath(example, file));
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            File.Copy(file, destination);
        }
    }

    [Fact]
    public void EachAcceptanceCreatesAFreshPrivateRosterWithoutAuthority()
    {
        var preview = Open();
        var review = Review(preview);
        Assert.Contains("preview only", preview.Output, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Calm and direct", preview.Output);
        Assert.Contains("Campaign reference: lantern-fund", preview.Output);
        Assert.DoesNotContain("Opened a fresh", preview.Output);
        AssertSuccess(Open("--accept", review, "--lobby", PathOf("first.json")));
        AssertSuccess(Open("--accept", review, "--lobby", PathOf("second.json")));
        var first = Read("first.json");
        var second = Read("second.json");
        Assert.NotEqual(first["id"]!.GetValue<Guid>(), second["id"]!.GetValue<Guid>());
        Assert.Equal("private", first["visibility"]!.GetValue<string>());
        Assert.False(first["sponsorEligible"]!.GetValue<bool>());
        Assert.Equal("lantern-fund", first["campaignReference"]!.GetValue<string>());
        var roster = first["roster"]!.AsArray();
        Assert.Equal(new[] { "human", "ai", "ai", "ai" }, roster.Select(s => s!["occupant"]!.GetValue<string>()));
        Assert.Equal(new[] { "beacon", "moth", "tess" }, roster.Skip(1).Select(s => s!["companion"]!["id"]!.GetValue<string>()));
        Assert.All(roster, seat => Assert.False(seat!.AsObject().ContainsKey("role")));
        Failure(Open("--accept", review, "--lobby", PathOf("first.json")), "first.json");
        Assert.Equal(first["id"]!.GetValue<Guid>(), Read("first.json")["id"]!.GetValue<Guid>());
    }

    [Fact]
    public void LinkDetectsDifferentRevisionAndRejectsPathsDisguisedAsDigests()
    {
        var link = File.ReadAllText(PathOf("crew.link")).Trim();
        var last = link[^1] == '0' ? '1' : '0';
        Failure(Command("open", link[..^1] + last, directory, "--trust", PathOf("trust.json")), "does not match");
        Failure(Command("open", "bagle:crew:v1:../../other.json", directory, "--trust", PathOf("trust.json")), "digest");
        Failure(Command("open", "https://example.invalid/crew.link", directory, "--trust", PathOf("trust.json")), "local crew link file");
        var crew = Read("crew.json");
        crew["title"] = "Another revision";
        Write("crew.json", crew);
        Failure(Open(), "does not match");
    }

    [Theory]
    [InlineData("credentials")]
    [InlineData("role")]
    [InlineData("memory")]
    [InlineData("execute")]
    [InlineData("lobbyId")]
    [InlineData("spendingAuthority")]
    public void SharedCompanionRejectsPrivateFieldsRatherThanCopyingThem(string field)
    {
        var portable = Read("marin.json");
        portable[field] = "private";
        Write("marin.json", portable);
        Failure(Command("import", PathOf("marin.json"), directory), field);
    }

    [Fact]
    public void AlteredCompanionCannotResolveAndExport()
    {
        var digest = Read("crew.json")["cast"]![0]!["digest"]!.GetValue<string>();
        var path = $"companions/{digest}.json";
        var companion = Read(path);
        companion["persona"]!["name"] = "Amended";
        Write(path, companion);
        Failure(Open(), "Altered companion preset");
        Failure(Command("export", directory, digest, PathOf("exported.json")), "Altered companion preset");
    }

    [Fact]
    public void RequiredArtifactBlocksBothAnUnavailableLocalFileAndAnExplicitOmission()
    {
        var frozen = Read("crew.lock.json");
        var runtime = Choice(frozen, "beacon/runtime");
        File.Delete(Artifact(runtime));
        Failure(Open(), "Unavailable local beacon/runtime");
        runtime["pin"] = null;
        ApproveFrozen(frozen);
        Failure(Open(), "Required preference unavailable or changed: beacon/runtime");
    }

    [Fact]
    public void FrozenReceiverVerifiesActualArtifactBytes()
    {
        File.AppendAllText(Artifact(Choice(Read("crew.lock.json"), "harness")), "changed");
        Failure(Open(), "Altered local artifact bytes: harness");
    }

    [Fact]
    public void DigestDoesNotSubstituteForAnApprovedOrigin()
    {
        var frozen = Read("crew.lock.json");
        Choice(frozen, "beacon/model")["pin"]!["source"] = "unapproved-origin";
        ApproveFrozen(frozen);
        Failure(Open(), "Unapproved origin or artifact identity for beacon/model");
    }

    [Fact]
    public void ScopeCanUseOwnPinnedToolButCannotBorrowOneFromAnotherCompanion()
    {
        var local = Read("override.json");
        Choice(local, "beacon/runtime")["scope"]!["tools"] = new JsonArray("read-seat-view");
        Write("override.json", local);
        Assert.Contains("tools [read-seat-view]", AssertSuccess(Open("--local", PathOf("override.json"))));

        Choice(local, "moth/runtime")["scope"]!["tools"] = new JsonArray("read-seat-view");
        Write("override.json", local);
        Failure(Open("--local", PathOf("override.json")), "Capability references an unpinned tool at moth/runtime: read-seat-view");
    }

    [Fact]
    public void UnsupportedTargetFailsEvenWithATrustedDigest()
    {
        var frozen = Read("crew.lock.json");
        frozen["target"] = "unsupported-rid";
        ApproveFrozen(frozen);
        Failure(Open(), "Unsupported target");
    }

    [Theory]
    [InlineData("linux-x64")]
    [InlineData("win-arm64")]
    public void UnsupportedHostCannotReviewAnApprovedLockAndArtifactsForItsOwnTarget(string host)
    {
        foreach (var name in new[] { "crew.lock.json", "trust.json" })
        {
            var content = File.ReadAllText(PathOf(name));
            File.WriteAllText(PathOf(name), content.Replace("win-x64", host, StringComparison.Ordinal));
        }
        ApproveFrozen(Read("crew.lock.json"));

        var result = CommandOnHost(host, "open", PathOf("crew.link"), directory, "--trust", PathOf("trust.json"));
        Failure(result, "Unsupported host");
        Assert.DoesNotContain("Review ID", result.Output);
    }

    [Fact]
    public void FrozenProfileRejectsWidenedPermissionsBeforeReview()
    {
        var profile = Read("crew.lock.json");
        Choice(profile, "beacon/model")["scope"]!["destinations"] = new JsonArray("https://new.example");
        Write("crew.lock.json", profile);
        Failure(Open(), "Frozen crew lock is not approved");
    }

    [Fact]
    public void LocalFallbackNeedsANewReviewAndNeverInheritsSponsorship()
    {
        var frozenReview = Review(Open());
        var local = Read("override.json");
        Choice(local, "moth/model")["pin"] = null;
        Choice(local, "tess/model")["pin"] = null;
        Write("override.json", local);
        File.Delete(Artifact(Choice(Read("crew.lock.json"), "beacon/model")));
        Failure(Open(), "Unavailable local beacon/model");
        var preview = Open("--local", PathOf("override.json"));
        var localReview = Review(preview);
        Assert.Contains("Local change", preview.Output);
        Assert.Contains("selected dmr-local-small", preview.Output);
        Assert.Contains("omitted", preview.Output);
        Assert.Contains("consents to the replacement or omission", preview.Output);
        Assert.DoesNotContain("Opened a fresh", preview.Output);
        Failure(Open("--local", PathOf("override.json"), "--accept", frozenReview), "review ID did not match");
        AssertSuccess(Open("--local", PathOf("override.json"), "--accept", localReview, "--lobby", PathOf("local.json")));
        Assert.Equal("local override", Read("local.json")["profileKind"]!.GetValue<string>());
        Assert.False(Read("local.json")["sponsorEligible"]!.GetValue<bool>());
    }

    [Fact]
    public void NewlyRequestedDestinationNeedsExactFreshRevocableGrant()
    {
        var original = Read("crew.lock.json");
        var originalScope = SetDestination(original, "https://approved.example");
        ApproveFrozen(original);
        Grant(original, originalScope);
        var originalReview = Review(Open("--grants", PathOf("grant.json")));
        AssertSuccess(Open("--grants", PathOf("grant.json"), "--accept", originalReview));

        var local = Read("override.json");
        var localScope = SetDestination(local, "https://new.example");
        Write("override.json", local);
        var review = Review(Open("--local", PathOf("override.json")));
        Failure(Open("--local", PathOf("override.json"), "--grants", PathOf("grant.json"), "--accept", review),
            "different profile");
        Failure(Open("--local", PathOf("override.json"), "--accept", review), "profile-specific local grants");
        Grant(local, originalScope);
        Failure(Open("--local", PathOf("override.json"), "--grants", PathOf("grant.json"), "--accept", review), "exact reviewed capability scope");
        Grant(local, localScope);
        AssertSuccess(Open("--local", PathOf("override.json"), "--grants", PathOf("grant.json"), "--accept", review,
            "--lobby", PathOf("local.json")));
        Assert.False(Read("local.json")["sponsorEligible"]!.GetValue<bool>());
        File.Delete(PathOf("grant.json"));
        Failure(Open("--local", PathOf("override.json"), "--accept", review), "profile-specific local grants");
    }

    [Fact]
    public void CompanionRoundTripAndRemixCreateADistinctImmutablePortableRevision()
    {
        var original = File.ReadAllBytes(PathOf("crew.json"));
        var originalLink = File.ReadAllText(PathOf("crew.link")).Trim();
        var imported = AssertSuccess(Command("import", PathOf("marin.json"), directory));
        var digest = imported.Split(' ')[^1].Trim();
        AssertSuccess(Command("export", directory, digest, PathOf("exported.json")));
        Assert.Equal(File.ReadAllBytes(PathOf("marin.json")), File.ReadAllBytes(PathOf("exported.json")));
        AssertSuccess(Command("import", PathOf("exported.json"), directory));
        AssertSuccess(Command("remix", directory, "moth", digest, PathOf("remix")));
        Assert.NotEqual(originalLink, File.ReadAllText(PathOf("remix/crew.link")).Trim());
        Assert.Equal(File.ReadAllText(PathOf("remix/crew.link")).Trim(),
            AssertSuccess(Command("link", PathOf("remix/crew.json"))).Trim());
        var remixed = Read("remix/crew.json");
        Assert.Equal("marin", remixed["cast"]![1]!["id"]!.GetValue<string>());
        Assert.Null(remixed["campaign"]);
        Assert.False(File.Exists(PathOf("remix/crew.lock.json")));
        AssertSuccess(Command("export", PathOf("remix"), digest, PathOf("exported-again.json")));
        Assert.Equal(File.ReadAllBytes(PathOf("marin.json")), File.ReadAllBytes(PathOf("exported-again.json")));
        AssertSuccess(Open());
        Assert.Equal(original, File.ReadAllBytes(PathOf("crew.json")));
        Failure(Command("remix", directory, "moth", digest, PathOf("remix")), "new directory");
    }

    public void Dispose() => Directory.Delete(directory, recursive: true);

    private string PathOf(string name) => Path.Combine(directory, name);
    private JsonNode Read(string name) => JsonNode.Parse(File.ReadAllText(PathOf(name)))!;
    private void Write(string name, JsonNode value) => File.WriteAllText(PathOf(name), value.ToJsonString());
    private static JsonNode Choice(JsonNode profile, string slot) => profile["selections"]!.AsArray()
        .Single(value => value!["slot"]!.GetValue<string>() == slot)!;
    private static string Digest(JsonNode value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value.ToJsonString())));
    private string Artifact(JsonNode selection) => PathOf($"artifacts/{selection["pin"]!["digest"]!.GetValue<string>()}.bin");

    private void ApproveFrozen(JsonNode profile)
    {
        Write("crew.lock.json", profile);
        var trust = Read("trust.json");
        trust["frozen"] = Digest(profile);
        Write("trust.json", trust);
    }

    private static JsonNode SetDestination(JsonNode profile, string destination)
    {
        var scope = Choice(profile, "beacon/model")["scope"]!;
        scope["destinations"] = new JsonArray(destination);
        return scope;
    }

    private void Grant(JsonNode profile, JsonNode scope) => Write("grant.json", new JsonObject
    {
        ["version"] = 1,
        ["profile"] = Digest(profile),
        ["capabilities"] = new JsonArray(new JsonObject { ["slot"] = "beacon/model", ["scope"] = scope.DeepClone() })
    });

    private (int Exit, string Output, string Error) Open(params string[] options) =>
        Command(["open", PathOf("crew.link"), directory, "--trust", PathOf("trust.json"), .. options]);

    private static (int Exit, string Output, string Error) Command(params string[] arguments) =>
        CommandOnHost("win-x64", arguments);

    private static (int Exit, string Output, string Error) CommandOnHost(string host, params string[] arguments)
    {
        using var output = new StringWriter();
        using var error = new StringWriter();
        return (CrewCommand.Run(arguments, output, error, host), output.ToString(), error.ToString());
    }

    private static string AssertSuccess((int Exit, string Output, string Error) result)
    {
        Assert.True(result.Exit == 0, result.Error);
        return result.Output;
    }

    private static string Review((int Exit, string Output, string Error) result) =>
        AssertSuccess(result).Split('\n').Single(line => line.StartsWith("Review ID: ", StringComparison.Ordinal))[11..].Trim();

    private static void Failure((int Exit, string Output, string Error) result, string message)
    {
        Assert.Equal(1, result.Exit);
        Assert.Contains(message, result.Error);
        Assert.DoesNotContain("Opened a fresh", result.Output);
    }
}
