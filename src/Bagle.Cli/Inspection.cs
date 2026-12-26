using System.Text.Json;
using Bagle.Evidence;

namespace Bagle.Cli;

internal static class Inspection
{
    public static int Run(string path, TextWriter output, TextWriter error)
    {
        try
        {
            using var stream = path == "-" ? Console.OpenStandardInput() : File.OpenRead(path);
            var run = EvidenceCodec.Read(stream);
            output.WriteLine($"Bagle evidence: {run.Manifest.Mode}, {run.Operator.Attempts.Length} sponsored attempt(s).");
            output.WriteLine($"Sources: {run.Ledger.Origin}, {run.Gateway.Origin}, {run.Operator.Origin}.");
            output.WriteLine("Format checked. Ledger inclusion and gameplay not verified.");
            return 0;
        }
        catch (JsonException)
        {
            error.WriteLine("Invalid or unsupported evidence bundle.");
            return 1;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error.WriteLine("Cannot read the evidence file.");
            return 1;
        }
    }
}
