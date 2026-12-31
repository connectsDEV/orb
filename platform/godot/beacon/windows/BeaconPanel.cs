using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Windows.Automation;

namespace Bagle.Beacon;

/// <summary>For the trusted controller of one separately approved, freshly launched export.</summary>
public sealed class BeaconPanel
{
    private const string PlayerDigest = "4fe5b5b35d3711482d7c1c1738a2a7dcb4ce253c30fc3e2b5f285e54cc291ce2";
    private const string PackDigest = "65171b65869ff617dc98d255affcdbe510c13e2ce2775e99d2899e76c32dad7d";
    private readonly Process child;
    private readonly nint handle;

    public enum Command { Claim, Push, Hold, Withdraw, Disconnect }

    public static void VerifyExport(string directory)
    {
        var root = new DirectoryInfo(directory);
        if (!root.Exists || root.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw Refused();
        VerifyFile(Path.Combine(directory, "Beacon.exe"), PlayerDigest);
        VerifyFile(Path.Combine(directory, "Beacon.pck"), PackDigest);
    }

    private static void VerifyFile(string name, string digest)
    {
        if (File.GetAttributes(name).HasFlag(FileAttributes.ReparsePoint)) throw Refused();
        using var stream = File.OpenRead(name);
        if (Convert.ToHexStringLower(SHA256.HashData(stream)) != digest) throw Refused();
    }

    public BeaconPanel(Process launchedChild, string verifiedDesktopDirectory)
    {
        child = launchedChild;
        VerifyExport(verifiedDesktopDirectory);
        string path = Path.GetFullPath(Path.Combine(verifiedDesktopDirectory, "Beacon.exe"));
        if (child.HasExited || !string.Equals(path, child.MainModule?.FileName, StringComparison.OrdinalIgnoreCase))
            throw Refused();
        handle = child.MainWindowHandle;
        if (handle == 0) throw Refused();
    }

    private static InvalidOperationException Refused() => new("Expected a single available control in the reviewed Beacon player.");

    private AutomationElementCollection Elements(ControlType type)
    {
        child.Refresh();
        if (child.HasExited || child.MainWindowHandle != handle) throw Refused();
        var window = AutomationElement.FromHandle(handle);
        if (window.Current.ProcessId != child.Id) throw Refused();
        return window.FindAll(TreeScope.Descendants, new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, type),
            new PropertyCondition(AutomationElement.ProcessIdProperty, child.Id),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false)));
    }

    private AutomationElement Control(ControlType type, string name)
    {
        var found = Elements(type).Cast<AutomationElement>().Where(item => item.Current.Name == name).Take(2).ToArray();
        if (found.Length != 1 || !found[0].Current.IsEnabled) throw Refused();
        return found[0];
    }

    private InvokePattern Button(string name) => (InvokePattern)Control(ControlType.Button, name).GetCurrentPattern(InvokePattern.Pattern);
    private ValuePattern Field(string name) => (ValuePattern)Control(ControlType.Edit, name).GetCurrentPattern(ValuePattern.Pattern);

    /// <summary>Supply the one-use material in memory only. Never retry an uncertain invoke.</summary>
    public void Connect(ushort port, string roomId, string participantHandle, string? admission)
    {
        if (port == 0 || string.IsNullOrEmpty(roomId) || roomId.Any(char.IsControl) || !Ticket(participantHandle) ||
            (admission is not null && !Ticket(admission))) throw Refused();
        // Resolve every control before touching the form. Never inspect any edit value.
        var endpoint = Field("WSS room endpoint");
        var project = Field("Project ID");
        var build = Field("Build ID");
        var match = Field("Room ID");
        var entry = Field("Admission (first join only)");
        var access = Field("Participant credential");
        var connect = Button("Connect / reconnect");
        endpoint.SetValue($"wss://127.0.0.1:{port}/desktop/room");
        project.SetValue("beacon-example");
        build.SetValue("beacon-2.1");
        match.SetValue(roomId);
        entry.SetValue(admission ?? "");
        access.SetValue(participantHandle);
        connect.Invoke();
    }

    private static bool Ticket(string value) => value.Length == 43 && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');

    public void Invoke(Command action) => Button(action switch
    {
        Command.Claim => "Claim offered seat",
        Command.Push => "Push",
        Command.Hold => "Hold",
        Command.Withdraw => "Withdraw seat authority",
        Command.Disconnect => "Disconnect",
        _ => throw Refused(),
    }).Invoke();

    public string[] VisibleLabels() => Elements(ControlType.Text).Cast<AutomationElement>()
        .Select(item => item.Current.Name)
        .Where(IsPlayerLabel)
        .ToArray();

    public static bool IsPlayerLabel(string label) =>
            label.StartsWith("Room: ", StringComparison.Ordinal) ||
            label.StartsWith("Suspended: ", StringComparison.Ordinal) ||
            label.StartsWith("Authority interrupted. ", StringComparison.Ordinal) ||
            label.StartsWith("Connect refused: ", StringComparison.Ordinal) ||
            label.StartsWith("Admission is required ", StringComparison.Ordinal) ||
            label.Contains(" not sent. ", StringComparison.Ordinal) ||
            label.StartsWith("Choice delivery may be unknown.", StringComparison.Ordinal) ||
            label.StartsWith("authenticate: ", StringComparison.Ordinal) || label.StartsWith("poll: ", StringComparison.Ordinal) ||
            label.StartsWith("observe: ", StringComparison.Ordinal) || label.StartsWith("snapshot: ", StringComparison.Ordinal) ||
            label.StartsWith("join: ", StringComparison.Ordinal) || label.StartsWith("resume: ", StringComparison.Ordinal) ||
            label.StartsWith("action: ", StringComparison.Ordinal) || label.StartsWith("claim: ", StringComparison.Ordinal) ||
            label.StartsWith("revoke: ", StringComparison.Ordinal) ||
            label.Contains(" / turn ", StringComparison.Ordinal) || label == "Board unavailable" ||
            label.StartsWith("Your seat: ", StringComparison.Ordinal) || label == "Spectating" ||
            label.StartsWith("Your action: ", StringComparison.Ordinal);
}
