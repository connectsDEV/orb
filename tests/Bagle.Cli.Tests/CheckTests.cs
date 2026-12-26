namespace Bagle.Cli.Tests;

public sealed class CheckTests
{
    [Theory]
    [InlineData("{\"version\":1,\"target\":\"linux-x64\",\"mode\":\"offline\"}", "Unsupported")]
    [InlineData("{\"version\":1,\"target\":\"win-x64\",\"mode\":\"docker-local\"}", "agent")]
    [InlineData("{\"version\":1,\"target\":\"win-x64\",\"mode\":\"docker-local\",\"agent\":\"/secret-example.yaml\"}", "relative")]
    [InlineData("{\"version\":2,\"target\":\"win-x64\",\"mode\":\"offline\"}", "version")]
    [InlineData("{\"version\":1,\"target\":\"win-x64\",\"mode\":\"offline\",\"secret-example\":true}", "Invalid")]
    [InlineData("{\"version\":1,\"version\":2,\"target\":\"win-x64\",\"mode\":\"offline\"}", "Invalid")]
    public void RejectsInvalidConfigurationWithoutEchoingIt(string json, string reason)
    {
        var path = Path.Join(Path.GetTempPath(), $"secret-example-{Guid.NewGuid()}.json");
        try
        {
            File.WriteAllText(path, json);
            var output = new StringWriter();
            var error = new StringWriter();
            Assert.NotEqual(0, Command.Run(["check", path], output, error, "win-x64"));
            Assert.Empty(output.ToString());
            Assert.Contains(reason, error.ToString());
            Assert.DoesNotContain("secret-example", error.ToString());
        }
        finally
        {
            File.Delete(path);
        }
    }

    [Fact]
    public void FailsClosedOnAnUnsupportedHost()
    {
        var error = new StringWriter();
        Assert.NotEqual(0, Command.Run(["check"], TextWriter.Null, error, "osx-arm64"));
        Assert.Contains("Unsupported", error.ToString());
    }

    [Fact]
    public void ARequiredMissingFileIsNotAnInvitationToUseDefaults()
    {
        var error = new StringWriter();
        Assert.NotEqual(0, Command.Run(["check", Path.Join(Path.GetTempPath(), Guid.NewGuid().ToString())], TextWriter.Null, error, "win-x64"));
        Assert.Contains("read", error.ToString());
    }

    [Theory]
    [InlineData(null, "Missing or empty")]
    [InlineData("", "Missing or empty")]
    [InlineData("agents: {}", "Docker Agent or Docker CLI")]
    public void ChecksAgentPrerequisitesRelativeToTheConfiguration(string? contents, string reason)
    {
        var folder = Directory.CreateTempSubdirectory();
        try
        {
            var config = Path.Join(folder.FullName, "local.json");
            File.WriteAllText(config, """{"version":1,"target":"win-x64","mode":"docker-local","agent":"secret-example.yaml"}""");
            if (contents is not null) File.WriteAllText(Path.Join(folder.FullName, "secret-example.yaml"), contents);
            var error = new StringWriter();
            Assert.NotEqual(0, Command.Run(["check", config], TextWriter.Null, error, "win-x64", folder.FullName));
            Assert.Contains(reason, error.ToString());
            Assert.DoesNotContain("secret-example", error.ToString());
        }
        finally
        {
            folder.Delete(true);
        }
    }

    [Fact]
    public void OfflinePreflightDoesNotRequireDockerOrCredentials()
    {
        var output = new StringWriter();
        Assert.Equal(0, Command.Run(["check"], output, TextWriter.Null, "win-x64"));
        Assert.Contains("offline", output.ToString());
    }
}
