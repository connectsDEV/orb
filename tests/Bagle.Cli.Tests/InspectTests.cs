namespace Bagle.Cli.Tests;

public sealed class InspectTests
{
    [Fact]
    public void SyntheticDataNeverLooksLikeConfirmedPayment()
    {
        var output = new StringWriter();
        var bundle = Path.Combine(AppContext.BaseDirectory, "synthetic.json");
        Assert.Equal(0, Command.Run(["inspect", bundle], output, TextWriter.Null, "win-x64"));
        Assert.Contains("synthetic", output.ToString(), StringComparison.OrdinalIgnoreCase);
        Assert.Contains("not verified", output.ToString(), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void InvalidEvidenceCannotEchoPrivateValues()
    {
        string path = Path.GetTempFileName();
        try
        {
            File.WriteAllText(path, """{"private-chat":"secret-example"}""");
            var error = new StringWriter();
            var output = new StringWriter();
            Assert.Equal(1, Command.Run(["inspect", path], output, error, "win-x64"));
            Assert.Empty(output.ToString());
            Assert.Contains("evidence", error.ToString());
            Assert.DoesNotContain("private-chat", error.ToString());
            Assert.DoesNotContain("secret-example", error.ToString());
        }
        finally
        {
            File.Delete(path);
        }
    }
}
