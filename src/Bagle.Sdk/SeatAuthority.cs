namespace Bagle.Sdk;

/// <summary>Trusted host's authority controller for one match. Create a new instance for a rematch.</summary>
public sealed class SeatAuthority
{
    private readonly object gate = new();
    private readonly IGameHarness gameHarness;
    private readonly TimeProvider clock;
    private readonly Dictionary<string, SeatState> seats = new(StringComparer.Ordinal);
    private readonly Dictionary<Guid, GameActionSubmission> pending = new();
    private long generation;
    private bool ended;

    public SeatAuthority(IGameHarness gameHarness, TimeProvider? clock = null)
    {
        ArgumentNullException.ThrowIfNull(gameHarness);
        if (gameHarness.ContractVersion != GameHarnessContract.Version)
            throw new NotSupportedException($"Unsupported game harness contract version: {gameHarness.ContractVersion}.");
        this.gameHarness = gameHarness;
        this.clock = clock ?? TimeProvider.System;
    }

    public Guid MatchId { get; } = Guid.NewGuid();

    /// <summary>Bind a fixed runtime, or omit it for a manually controlled seat.</summary>
    public SeatBinding Bind(string seatId, DialoguePermission dialoguePermission = DialoguePermission.Disabled,
        IAgentRuntime? runtime = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(seatId);
        lock (gate)
        {
            if (ended)
                return new(null, SeatIdleReason.MatchEnded);

            seats.TryGetValue(seatId, out var state);
            if (state?.Pending == true)
                return new(null, SeatIdleReason.PendingGameEffect);
            if (state?.Lease is not null)
                return new(null, SeatIdleReason.AlreadyBound);

            var seat = new SeatAddress(MatchId, seatId);
            if (ReadSnapshot(seat) is null)
                return new(null, SeatIdleReason.SeatUnavailable);

            if (state is null)
                seats.Add(seatId, state = new());
            var lease = new SeatLease(this, seat, checked(++generation), dialoguePermission, runtime);
            state.Lease = lease;
            return new(lease, SeatIdleReason.None);
        }
    }

    /// <summary>Revoke immediately. An already dispatched effect remains pending until acknowledged.</summary>
    public bool Revoke(SeatLease lease)
    {
        lock (gate)
        {
            if (ActiveState(lease) is not { } state)
                return false;
            Revoke(state);
            return true;
        }
    }

    public void EndMatch()
    {
        lock (gate)
        {
            ended = true;
            foreach (var state in seats.Values)
                Revoke(state);
        }
    }

    /// <summary>Resolve a native outcome once, even if the original controller has been revoked.</summary>
    public ActionResult? Acknowledge(EffectAcknowledgment acknowledgment)
    {
        var status = acknowledgment.Outcome switch
        {
            EffectOutcome.Confirmed => ActionStatus.Confirmed,
            EffectOutcome.Rejected => ActionStatus.Rejected,
            _ => throw new ArgumentOutOfRangeException(nameof(acknowledgment)),
        };
        lock (gate)
        {
            if (!pending.Remove(acknowledgment.SubmissionId, out var submission))
                return null;
            var state = seats[submission.Seat.SeatId];
            state.Pending = false;
            if (status == ActionStatus.Rejected)
                state.LastDispatchedRevision = null;
            return new(submission.Seat, submission.Generation, submission.ProposalId, submission.SubmissionId,
                status, status == ActionStatus.Confirmed ? ActionRejection.None : ActionRejection.GameRejected);
        }
    }

    internal SeatView? ReadView(SeatLease lease)
    {
        lock (gate)
        {
            if (ActiveState(lease) is not { } state)
                return null;
            if (ReadSnapshot(lease.Seat) is not { } snapshot)
                return lease.LastView = null;

            var legalActions = !state.Pending && state.LastDispatchedRevision != snapshot.Revision
                && clock.GetUtcNow() < snapshot.Deadline
                ? SelectVisible(snapshot.LegalActions, snapshot, static item => item.Visibility, static item => item.Action)
                : [];
            return lease.LastView = new(lease.Seat, lease.Generation, snapshot.Revision, snapshot.Phase, snapshot.Role,
                snapshot.LifeState, snapshot.Deadline,
                SelectVisible(snapshot.Observations, snapshot, static item => item.Visibility, static item => item.Text),
                lease.DialoguePermission, SelectDialogue(snapshot, lease.DialoguePermission), legalActions);
        }
    }

    internal ActionResult Propose(SeatLease lease, ActionProposal proposal, SeatView? decisionView = null,
        CancellationToken cancellationToken = default)
    {
        lock (gate)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var rejection = Validate(lease, proposal, decisionView ?? lease.LastView, out var state, out var snapshot);
            if (rejection != ActionRejection.None)
                return Result(ActionStatus.Rejected, rejection, null);

            var submission = new GameActionSubmission(Guid.NewGuid(), lease.Seat, lease.Generation, snapshot!.Revision,
                proposal.ProposalId, proposal.ChoiceId, snapshot.Phase, snapshot.LifeState, snapshot.Deadline);
            (lease.UsedProposals ??= new()).Add(proposal.ProposalId);
            state!.Pending = true;
            pending.Add(submission.SubmissionId, submission);
            var previousRevision = state.LastDispatchedRevision;
            state.LastDispatchedRevision = snapshot.Revision;
            // If dispatch throws, its effect is unknown. Preserve the pending submission for native reconciliation.
            if (!gameHarness.TrySubmit(submission))
            {
                pending.Remove(submission.SubmissionId);
                state.Pending = false;
                state.LastDispatchedRevision = previousRevision;
                return Result(ActionStatus.Rejected, ActionRejection.GameRejected, submission.SubmissionId);
            }
            return Result(ActionStatus.Submitted, ActionRejection.None, submission.SubmissionId);
        }

        ActionResult Result(ActionStatus status, ActionRejection rejection, Guid? id) =>
            new(lease.Seat, lease.Generation, proposal.ProposalId, id, status, rejection);
    }

    private ActionRejection Validate(SeatLease lease, ActionProposal proposal, SeatView? view,
        out SeatState? state, out SeatSnapshot? snapshot)
    {
        snapshot = null;
        state = ActiveState(lease);
        if (state is null)
            return ActionRejection.Revoked;
        if (proposal.Seat != lease.Seat)
            return ActionRejection.WrongSeat;
        if (proposal.Generation != lease.Generation)
            return ActionRejection.StaleGeneration;
        if (lease.UsedProposals?.Contains(proposal.ProposalId) == true)
            return ActionRejection.DuplicateProposal;
        if (state.Pending)
            return ActionRejection.PendingGameEffect;
        if (view is null || proposal.Revision != view.Revision
            || state.LastDispatchedRevision == proposal.Revision || ReadSnapshot(lease.Seat) is not { } current
            || current.Revision != view.Revision || current.Phase != view.Phase || current.Role != view.Role
            || current.LifeState != view.LifeState || current.Deadline != view.Deadline)
            return ActionRejection.StaleView;
        if (clock.GetUtcNow() >= current.Deadline)
            return ActionRejection.DeadlineExpired;
        if (proposal.ProposalId == Guid.Empty || !ContainsChoice(view.LegalActions, proposal.ChoiceId))
            return ActionRejection.IllegalChoice;
        foreach (var choice in current.LegalActions)
        {
            if (choice.Action.ChoiceId == proposal.ChoiceId && Permits(choice.Visibility, current))
            {
                snapshot = current;
                return ActionRejection.None;
            }
        }
        return ActionRejection.IllegalChoice;
    }

    private static bool ContainsChoice(IReadOnlyList<LegalAction> actions, string choiceId)
    {
        foreach (var action in actions)
            if (action.ChoiceId == choiceId)
                return true;
        return false;
    }

    private SeatSnapshot? ReadSnapshot(SeatAddress seat)
    {
        var snapshot = gameHarness.ReadSeat(seat);
        return snapshot?.Seat == seat ? snapshot : null;
    }

    private SeatState? ActiveState(SeatLease lease) => !ended && lease.Seat.MatchId == MatchId
        && seats.TryGetValue(lease.Seat.SeatId, out var state) && ReferenceEquals(state.Lease, lease) ? state : null;

    private static void Revoke(SeatState state)
    {
        if (state.Lease is not { } lease)
            return;
        state.Lease = null;
        lease.Revoke();
    }

    private static bool Permits(SeatVisibility access, SeatSnapshot snapshot) =>
        (access.SeatId is null || access.SeatId == snapshot.Seat.SeatId)
        && (access.Role is null || access.Role == snapshot.Role)
        && (access.Phase is null || access.Phase == snapshot.Phase)
        && (access.LifeState is null || access.LifeState == snapshot.LifeState)
        && (access.Channel is null || snapshot.Channels.Contains(access.Channel, StringComparer.Ordinal));

    private static IReadOnlyList<TOutput> SelectVisible<TInput, TOutput>(IReadOnlyList<TInput> items,
        SeatSnapshot snapshot, Func<TInput, SeatVisibility> scope, Func<TInput, TOutput> project)
    {
        List<TOutput>? allowed = null;
        foreach (var item in items)
            if (Permits(scope(item), snapshot))
                (allowed ??= []).Add(project(item));
        return allowed is null ? [] : allowed.AsReadOnly();
    }

    private static IReadOnlyList<DialogueLine> SelectDialogue(SeatSnapshot snapshot, DialoguePermission permission)
    {
        if (permission is not (DialoguePermission.Local or DialoguePermission.External))
            return [];
        List<DialogueLine>? lines = null;
        for (var i = snapshot.Dialogue.Count - 1; i >= 0; i--)
        {
            var line = snapshot.Dialogue[i];
            if (line.Text.Length > GameHarnessContract.MaxDialogueCharactersPerLine
                || (line.Consent != DialoguePermission.External
                    && (line.Consent != DialoguePermission.Local || permission == DialoguePermission.External))
                || !snapshot.Channels.Contains(line.Channel, StringComparer.Ordinal) || !Permits(line.Visibility, snapshot))
                continue;
            (lines ??= []).Add(new(line.Channel, line.Text));
            if (lines.Count == GameHarnessContract.MaxDialogueLines)
                break;
        }
        if (lines is null)
            return [];
        lines.Reverse();
        return lines.AsReadOnly();
    }

    private sealed class SeatState
    {
        public SeatLease? Lease;
        public bool Pending;
        public long? LastDispatchedRevision;
    }
}

/// <summary>Revocable authority for exactly one match, seat and controller generation.</summary>
public sealed class SeatLease
{
    private readonly SeatAuthority authority;
    private readonly CancellationTokenSource revoked = new();

    private readonly IAgentRuntime? runtime;

    internal SeatLease(SeatAuthority authority, SeatAddress seat, long generation,
        DialoguePermission dialoguePermission, IAgentRuntime? runtime)
    {
        this.authority = authority;
        this.runtime = runtime;
        Seat = seat;
        Generation = generation;
        DialoguePermission = dialoguePermission;
    }

    public SeatAddress Seat { get; }
    public long Generation { get; }
    internal DialoguePermission DialoguePermission { get; }
    internal SeatView? LastView { get; set; }
    internal HashSet<Guid>? UsedProposals { get; set; }

    public SeatView? ReadView() => authority.ReadView(this);
    public ActionResult Propose(ActionProposal proposal) => runtime is null
        ? authority.Propose(this, proposal)
        : throw new InvalidOperationException("Direct proposals require a manual seat binding.");

    /// <summary>
    /// Give a runtime only its projected view. Revocation and host cancellation cancel inference
    /// best-effort; neither can turn an already submitted game action into an unsent action.
    /// </summary>
    public async ValueTask<ActionResult?> RunDecisionAsync(CancellationToken cancellationToken = default)
    {
        if (runtime is null) throw new InvalidOperationException("Bind a runtime to run a decision.");
        using var decision = CancellationTokenSource.CreateLinkedTokenSource(revoked.Token, cancellationToken);
        var token = decision.Token;
        token.ThrowIfCancellationRequested();
        if (ReadView() is not { LegalActions.Count: > 0 } view)
            return null;
        token.ThrowIfCancellationRequested();
        var proposal = await runtime.DecideAsync(view, token).ConfigureAwait(false);
        token.ThrowIfCancellationRequested();
        return proposal is null ? null : authority.Propose(this, proposal, view, token);
    }

    internal void Revoke()
    {
        LastView = null;
        UsedProposals = null;
        // Mark cancellation now, but don't run external callbacks under the authority lock.
        _ = ObserveCancellationAsync(revoked.CancelAsync());
    }

    private static async Task ObserveCancellationAsync(Task cancellation)
    {
        try
        {
            await cancellation.ConfigureAwait(false);
        }
        catch (AggregateException)
        {
            // A runtime's cancellation callback cannot prevent the authority from revoking it.
        }
    }
}
