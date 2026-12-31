using Bagle.Beacon;

// Observation filtering only: no game, UI automation or live process needed.
string[] expected = [
    "observe: unavailable", "snapshot: forbidden", "Your seat: R #1",
    "Suspended: focus the game and reconnect. No choice will be resent.",
    "Authority interrupted. Play is unavailable; no choice will be resent.",
    "Choice delivery may be unknown. No choice will be resent."
];
string[] labels = ["Participant credential", "Admission (first join only)", "Project ID", "Room ID",
    .. expected, "Another snapshot: forbidden", "Push", "unrelated window", ""];
if (!labels.Where(BeaconPanel.IsPlayerLabel).SequenceEqual(expected))
    throw new InvalidOperationException("Beacon status labels did not match the permitted observations.");
Console.WriteLine("Automatic observe/snapshot refusals, suspension, interruption and unrelated-label exclusion passed.");
