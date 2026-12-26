namespace Bagle.Sdk;

public static class GameHarnessContract
{
    public const int Version = 1;
    public const int MaxDialogueLines = 16;
    public const int MaxDialogueCharactersPerLine = 512;
}

/// <summary>The trusted game integration. Never pass this object to an agent runtime.</summary>
public interface IGameHarness
{
    int ContractVersion { get; }

    /// <summary>
    /// Read a stable, classified snapshot for precisely this seat, or null if unavailable.
    /// Advance Revision whenever a change could invalidate a decision; do not reuse a revision
    /// within a match. Historical dialogue must retain its original recipient restrictions.
    /// </summary>
    SeatSnapshot? ReadSeat(SeatAddress seat);

    /// <summary>
    /// Atomically validate the submission against the live game (including its revision,
    /// phase, life state and deadline) and enqueue it or reject it without side effects.
    /// True means dispatched, not confirmed. Report the eventual native outcome separately
    /// to the host, by SubmissionId; do not reenter SeatAuthority from either harness method.
    /// Both methods must return promptly, without waiting for a game effect or acknowledgment.
    /// </summary>
    bool TrySubmit(GameActionSubmission submission);
}

/// <summary>A decision loop or its runtime adapter. The host chooses its dialogue permission.</summary>
public interface IAgentRuntime
{
    ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken);
}

public readonly record struct SeatAddress(Guid MatchId, string SeatId);

public enum SeatLifeState { Living, Ghost }

/// <summary>Whether the host may pass table talk across this seat's runtime seam.</summary>
public enum DialoguePermission { Disabled, Local, External }

/// <summary>
/// All specified restrictions must match. Use only explicit public text for unrestricted facts;
/// for private information, classify against the game rules, including the original recipient
/// seat when needed. Channel means the seat must currently be allowed to listen on it.
/// </summary>
public sealed record SeatVisibility(string? SeatId = null, string? Role = null, string? Phase = null,
    SeatLifeState? LifeState = null, string? Channel = null);

public sealed record ScopedObservation(string Text, SeatVisibility Visibility);

/// <summary>
/// Untrusted speech. Channel is mandatory. Consent describes permitted use of this line,
/// not the recipient's or runtime's permission; those are checked separately.
/// </summary>
public sealed record ScopedDialogue(string Text, string Channel, DialoguePermission Consent, SeatVisibility Visibility);

/// <summary>An opaque choice from the game; all parameters are already bound to the choice ID.</summary>
public sealed record LegalAction(string ChoiceId, string Description);
public sealed record ScopedAction(LegalAction Action, SeatVisibility Visibility);

/// <summary>
/// The trusted harness supplies this classified data, not its engine state. Channels identify
/// just the seat's current listening permissions. Dialogue candidates are oldest first.
/// </summary>
public sealed record SeatSnapshot(SeatAddress Seat, long Revision, string Phase, string Role,
    SeatLifeState LifeState, DateTimeOffset Deadline, IReadOnlyList<string> Channels,
    IReadOnlyList<ScopedObservation> Observations, IReadOnlyList<ScopedDialogue> Dialogue,
    IReadOnlyList<ScopedAction> LegalActions);

/// <summary>Only data currently lawful for this seat; dialogue is not an authority source.</summary>
public sealed record SeatView(SeatAddress Seat, long Generation, long Revision, string Phase, string Role,
    SeatLifeState LifeState, DateTimeOffset Deadline, IReadOnlyList<string> Observations,
    DialoguePermission DialoguePermission, IReadOnlyList<DialogueLine> Dialogue, IReadOnlyList<LegalAction> LegalActions);

public sealed record DialogueLine(string Channel, string Text);

public sealed record ActionProposal(SeatAddress Seat, long Generation, long Revision, Guid ProposalId, string ChoiceId);

public sealed record GameActionSubmission(Guid SubmissionId, SeatAddress Seat, long Generation, long Revision,
    Guid ProposalId, string ChoiceId, string Phase, SeatLifeState LifeState, DateTimeOffset Deadline);

public enum EffectOutcome { Rejected, Confirmed }
public readonly record struct EffectAcknowledgment(Guid SubmissionId, EffectOutcome Outcome);

public enum ActionStatus { Rejected, Submitted, Confirmed }

public enum ActionRejection
{
    None, Revoked, WrongSeat, StaleGeneration, StaleView, DeadlineExpired, IllegalChoice,
    DuplicateProposal, PendingGameEffect, GameRejected,
}

public sealed record ActionResult(SeatAddress Seat, long Generation, Guid ProposalId, Guid? SubmissionId,
    ActionStatus Status, ActionRejection Rejection);

public enum SeatIdleReason { None, MatchEnded, SeatUnavailable, AlreadyBound, PendingGameEffect }

public sealed record SeatBinding(SeatLease? Lease, SeatIdleReason IdleReason);
