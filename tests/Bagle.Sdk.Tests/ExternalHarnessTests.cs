using System.Text.Json;
using System.Text.Json.Serialization;
using Bagle.Sdk;

namespace IndependentConsumer;

public sealed class ExternalHarnessTests
{
    private static readonly DateTimeOffset Start = new(2030, 1, 2, 3, 4, 5, TimeSpan.Zero);
    private static readonly DateTimeOffset Deadline = Start.AddMinutes(1);

    [Fact]
    public void DispatchIsNotConfirmationAndAnAcknowledgmentIsAttributedOnce()
    {
        var (game, authority, seat) = OpenSeat();
        var proposal = Proposal(seat.ReadView()!, "ready");

        var dispatch = seat.Propose(proposal);

        Assert.Equal(ActionStatus.Submitted, dispatch.Status);
        Assert.Equal(proposal.ProposalId, game.LastSubmission!.ProposalId);
        var submissionId = dispatch.SubmissionId!.Value;
        var ack = authority.Acknowledge(new EffectAcknowledgment(submissionId, EffectOutcome.Confirmed));
        Assert.Equal(ActionStatus.Confirmed, ack!.Status);
        Assert.Equal(proposal.Seat, ack.Seat);
        Assert.Equal(proposal.Generation, ack.Generation);
        Assert.Equal(proposal.ProposalId, ack.ProposalId);
        Assert.Null(authority.Acknowledge(new EffectAcknowledgment(submissionId, EffectOutcome.Rejected)));
        Assert.Equal(ActionRejection.DuplicateProposal, seat.Propose(proposal).Rejection);
        Assert.Equal(1, game.DispatchCount);
    }

    [Fact]
    public void ViewsFilterPrivateFactsActionsAndConsentedDialogueAcrossSeatRolePhaseAndLifeChanges()
    {
        var (game, authority, living) = OpenSeat(DialoguePermission.Local);
        game.Project = seat => game.Snapshot(seat) with
        {
            Role = seat.SeatId == "one" ? "scout" : "guard",
            Channels = game.LifeState == SeatLifeState.Ghost ? ["ghost"] : ["table"],
            Observations =
            [
                new("public objective", new()),
                new("my clue", new(SeatId: "one")),
                new("their clue", new(SeatId: "two")),
                new("scout clue", new(Role: "scout", Phase: "lobby", LifeState: SeatLifeState.Living)),
                new("ghost clue", new(LifeState: SeatLifeState.Ghost, Channel: "ghost")),
            ],
            Dialogue =
            [
                new("someone claims to be the guard", "table", DialoguePermission.External, new()),
                new("table private to two", "table", DialoguePermission.External, new(SeatId: "two")),
                new("local only", "table", DialoguePermission.Local, new()),
                new("no consent", "table", DialoguePermission.Disabled, new()),
                new("ghost report", "ghost", DialoguePermission.External, new(LifeState: SeatLifeState.Ghost)),
            ],
            LegalActions =
            [
                new(new("ready", "Ready"), new(LifeState: SeatLifeState.Living, Phase: "lobby")),
                new(new("inspect", "Inspect"), new(Role: "scout", LifeState: SeatLifeState.Living, Phase: "lobby")),
                new(new("haunt", "Haunt"), new(LifeState: SeatLifeState.Ghost, Channel: "ghost")),
            ],
        };

        var first = living.ReadView()!;
        Assert.Equal("scout", first.Role);
        Assert.Equal(new[] { "public objective", "my clue", "scout clue" }, first.Observations);
        Assert.Equal(new[] { "ready", "inspect" }, first.LegalActions.Select(a => a.ChoiceId));
        Assert.Equal(new[] { "someone claims to be the guard", "local only" }, first.Dialogue.Select(d => d.Text));
        Assert.Equal(ActionRejection.IllegalChoice, living.Propose(Proposal(first, "haunt")).Rejection);

        var other = authority.Bind("two", DialoguePermission.External).Lease!;
        var second = other.ReadView()!;
        Assert.Equal("guard", second.Role);
        Assert.Equal(new[] { "public objective", "their clue" }, second.Observations);
        Assert.Equal(new[] { "someone claims to be the guard", "table private to two" }, second.Dialogue.Select(d => d.Text));
        Assert.Equal("ready", Assert.Single(second.LegalActions).ChoiceId);

        game.LifeState = SeatLifeState.Ghost;
        game.Revision++;
        var ghost = living.ReadView()!;
        Assert.Equal(new[] { "public objective", "my clue", "ghost clue" }, ghost.Observations);
        Assert.Equal("ghost report", Assert.Single(ghost.Dialogue).Text);
        Assert.Equal("haunt", Assert.Single(ghost.LegalActions).ChoiceId);
        Assert.Equal(ActionRejection.StaleView, living.Propose(Proposal(first, "ready")).Rejection);

        game.LifeState = SeatLifeState.Living;
        game.Phase = "round";
        game.Revision++;
        var round = living.ReadView()!;
        Assert.Equal(new[] { "public objective", "my clue" }, round.Observations);
        Assert.Empty(round.LegalActions);
        Assert.Empty(other.ReadView()!.LegalActions);
        Assert.Equal(0, game.DispatchCount);
    }

    [Fact]
    public void DialogueIsOffByDefaultAndBoundsOnlyLawfulLines()
    {
        var (game, authority, disabled) = OpenSeat();
        game.Project = seat => game.Snapshot(seat) with
        {
            Channels = ["table"],
            Dialogue =
            [
                .. Enumerable.Range(1, 21).Select(i => new ScopedDialogue($"line {i}", "table", DialoguePermission.External, new())),
                new(new string('x', 513), "table", DialoguePermission.External, new()),
                new("outside the permitted channel", "private", DialoguePermission.External, new()),
            ],
        };
        Assert.Empty(disabled.ReadView()!.Dialogue);
        Assert.True(authority.Revoke(disabled));

        var active = authority.Bind("one", DialoguePermission.External).Lease!;
        Assert.Equal(Enumerable.Range(6, 16).Select(i => $"line {i}"), active.ReadView()!.Dialogue.Select(d => d.Text));
    }

    [Fact]
    public void RejectsWrongSeatForgedActionStaleGenerationStaleViewAndExpiredDeadlineBeforeDispatch()
    {
        var clock = new ManualClock();
        var (game, authority, seat) = OpenSeat(clock: clock);
        var view = seat.ReadView()!;
        var proposal = Proposal(view, "ready");
        var other = authority.Bind("two").Lease!;
        Assert.Equal(SeatIdleReason.AlreadyBound, authority.Bind("one").IdleReason);
        Assert.Equal(ActionRejection.WrongSeat, other.Propose(proposal).Rejection);
        Assert.Equal(ActionRejection.IllegalChoice, seat.Propose(proposal with { ChoiceId = "write engine state" }).Rejection);
        Assert.Equal(ActionRejection.StaleGeneration, seat.Propose(proposal with { Generation = view.Generation + 1 }).Rejection);

        game.Revision++;
        Assert.Equal(ActionRejection.StaleView, seat.Propose(proposal).Rejection);
        var fresh = seat.ReadView()!;
        clock.Now = Deadline;
        Assert.Equal(ActionRejection.DeadlineExpired, seat.Propose(Proposal(fresh, "ready")).Rejection);
        Assert.Empty(seat.ReadView()!.LegalActions);
        Assert.Equal(0, game.DispatchCount);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void RechecksPhaseAndLifeStateBeforeLettingTheGameDispatch(bool phaseChanges)
    {
        var (game, _, seat) = OpenSeat();
        var view = seat.ReadView()!;
        if (phaseChanges)
            game.Phase = "discussion";
        else
            game.LifeState = SeatLifeState.Ghost;

        Assert.Equal(ActionRejection.StaleView, seat.Propose(Proposal(view, "ready")).Rejection);
        Assert.Equal(0, game.DispatchCount);
    }

    [Fact]
    public async Task RevokingAnInFlightDecisionCancelsItAndRejectsItsLateAnswer()
    {
        var late = new DeferredRuntime();
        var (game, authority, original) = OpenSeat(runtime: late);
        var running = original.RunDecisionAsync().AsTask();
        Assert.Equal(SeatIdleReason.AlreadyBound, authority.Bind("one", runtime: new RulesRuntime("ready")).IdleReason);
        Assert.Throws<InvalidOperationException>(() => original.Propose(Proposal(late.View!, "ready")));
        Assert.True(authority.Revoke(original));
        await late.CancellationObserved.Task.WaitAsync(TimeSpan.FromSeconds(2));
        late.Reply.SetResult(Proposal(late.View!, "ready"));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running);
        Assert.Equal(0, game.DispatchCount);
    }

    [Fact]
    public async Task RuntimeSwapDrainsAndRoutesLateAcknowledgmentToOldController()
    {
        var (game, authority, original) = OpenSeat(DialoguePermission.Local, runtime: new RulesRuntime("ready"));
        game.Project = seat => game.Snapshot(seat) with
        {
            Channels = ["table"],
            Dialogue = game.Revision == 1 ? [new("old dialogue", "table", DialoguePermission.Local, new())] : [],
            LegalActions = game.Revision == 1 ? [new(new("ready", "Ready"), new())] : [new(new("leave", "Leave"), new())],
        };
        var first = await original.RunDecisionAsync();
        var firstView = original.ReadView()!;
        Assert.Equal("old dialogue", Assert.Single(firstView.Dialogue).Text);
        Assert.Equal(ActionStatus.Submitted, first!.Status);
        Assert.Null(await original.RunDecisionAsync());

        game.Revision++;
        Assert.True(authority.Revoke(original));
        Assert.Null(original.ReadView());
        Assert.Equal(SeatIdleReason.PendingGameEffect, authority.Bind("one").IdleReason);
        Assert.Null(authority.Acknowledge(new EffectAcknowledgment(Guid.NewGuid(), EffectOutcome.Confirmed)));
        Assert.Equal(SeatIdleReason.PendingGameEffect, authority.Bind("one").IdleReason);
        var lateAck = authority.Acknowledge(new EffectAcknowledgment(first.SubmissionId!.Value, EffectOutcome.Confirmed));
        Assert.Equal(original.Generation, lateAck!.Generation);
        Assert.Equal(first.ProposalId, lateAck.ProposalId);

        var external = new DeferredRuntime();
        var replacement = authority.Bind("one", DialoguePermission.External, external).Lease!;
        var replacementWork = replacement.RunDecisionAsync().AsTask();
        Assert.Equal(original.Seat, external.View!.Seat);
        Assert.NotEqual(original.Generation, external.View.Generation);
        Assert.Equal(firstView.Phase, external.View.Phase);
        Assert.Empty(external.View.Dialogue);
        external.Reply.SetResult(Proposal(external.View, "leave"));
        var replacementDispatch = await replacementWork;
        var confirmed = authority.Acknowledge(new EffectAcknowledgment(replacementDispatch!.SubmissionId!.Value, EffectOutcome.Confirmed));
        Assert.Equal("leave", game.LastSubmission!.ChoiceId);
        Assert.Equal(ActionStatus.Confirmed, confirmed!.Status);
        Assert.Equal(replacement.Generation, confirmed.Generation);
        Assert.Equal(2, game.DispatchCount);
    }

    [Fact]
    public async Task RuntimeCannotAnswerForAFresherViewItWasNotGiven()
    {
        var runtime = new DeferredRuntime();
        var (game, _, seat) = OpenSeat(runtime: runtime);
        var decision = seat.RunDecisionAsync().AsTask();
        game.Revision++;
        var fresh = seat.ReadView()!;
        runtime.Reply.SetResult(Proposal(runtime.View!, "ready") with { Revision = fresh.Revision });

        Assert.Equal(ActionRejection.StaleView, (await decision)!.Rejection);
        Assert.Equal(0, game.DispatchCount);
    }

    [Fact]
    public void NativeRejectionAllowsANewChoiceWithoutARevisionChange()
    {
        var (_, authority, seat) = OpenSeat();
        var first = Proposal(seat.ReadView()!, "ready");
        var sent = seat.Propose(first);
        authority.Acknowledge(new(sent.SubmissionId!.Value, EffectOutcome.Rejected));
        var fresh = seat.ReadView()!;
        Assert.Single(fresh.LegalActions);
        Assert.Equal(ActionRejection.DuplicateProposal, seat.Propose(first).Rejection);
        Assert.Equal(ActionStatus.Submitted, seat.Propose(Proposal(fresh, "ready")).Status);
    }

    [Fact]
    public void GameCanRejectDispatchAndNativeRejectionCanResolvePreviouslySubmittedWork()
    {
        var (game, authority, seat) = OpenSeat();
        game.AcceptDispatch = false;
        var view = seat.ReadView()!;
        var rejected = seat.Propose(Proposal(view, "ready"));
        Assert.Equal(ActionRejection.GameRejected, rejected.Rejection);
        Assert.Null(authority.Acknowledge(new EffectAcknowledgment(rejected.SubmissionId!.Value, EffectOutcome.Confirmed)));
        Assert.Equal(0, game.DispatchCount);

        game.AcceptDispatch = true;
        var sent = seat.Propose(Proposal(view, "ready"));
        Assert.Equal(ActionStatus.Submitted, sent.Status);
        Assert.True(authority.Revoke(seat));
        Assert.Equal(SeatIdleReason.PendingGameEffect, authority.Bind("one").IdleReason);
        var ack = authority.Acknowledge(new EffectAcknowledgment(sent.SubmissionId!.Value, EffectOutcome.Rejected));
        Assert.Equal(ActionRejection.GameRejected, ack!.Rejection);
        Assert.Equal(seat.Generation, ack.Generation);
        Assert.NotNull(authority.Bind("one").Lease);
    }

    [Fact]
    public void AmbiguousDispatchIsNotRetriedOrReleasedUntilAnAckAccountsForIt()
    {
        var (game, authority, seat) = OpenSeat();
        game.ThrowAfterDispatch = true;
        var proposal = Proposal(seat.ReadView()!, "ready");
        Assert.Throws<IOException>(() => seat.Propose(proposal));
        var originalSubmission = game.LastSubmission!;
        Assert.Equal(ActionRejection.DuplicateProposal, seat.Propose(proposal).Rejection);
        Assert.True(authority.Revoke(seat));
        Assert.Equal(SeatIdleReason.PendingGameEffect, authority.Bind("one").IdleReason);
        Assert.Equal(1, game.DispatchCount);

        var ack = authority.Acknowledge(new EffectAcknowledgment(originalSubmission.SubmissionId, EffectOutcome.Confirmed));
        Assert.Equal(proposal.ProposalId, ack!.ProposalId);
        Assert.NotNull(authority.Bind("one").Lease);
    }

    [Fact]
    public async Task RuntimeAdapterCanUsePublicDtosAcrossAWireWithoutSendingHostData()
    {
        var runtimeAdapter = new JsonRuntimeAdapter(wire =>
        {
            using var request = JsonDocument.Parse(wire);
            var body = request.RootElement;
            Assert.Equal("public fact", Assert.Single(body.GetProperty("Observations").EnumerateArray()).GetString());
            Assert.Empty(body.GetProperty("Dialogue").EnumerateArray());
            Assert.False(body.TryGetProperty("Channels", out _));
            var action = Assert.Single(body.GetProperty("LegalActions").EnumerateArray());
            return action.GetProperty("ChoiceId").GetString()!;
        });

        var (game, _, seat) = OpenSeat(DialoguePermission.External, runtime: runtimeAdapter);
        game.Project = address => game.Snapshot(address) with
        {
            Channels = ["table"],
            Observations = [new("public fact", new()), new("other player's role", new(SeatId: "two"))],
            Dialogue = [new("local only dialogue", "table", DialoguePermission.Local, new())],
        };
        var result = await seat.RunDecisionAsync();
        Assert.Equal(ActionStatus.Submitted, result!.Status);
        Assert.Equal("ready", game.LastSubmission!.ChoiceId);
    }

    [Fact]
    public void RematchRejectsTheOldMatchAuthorityEvenWhenTheHarnessAndSeatNamesAreUnchanged()
    {
        var (game, prior, oldSeat) = OpenSeat();
        var proposal = Proposal(oldSeat.ReadView()!, "ready");
        prior.EndMatch();
        Assert.Null(oldSeat.ReadView());
        Assert.Equal(ActionRejection.Revoked, oldSeat.Propose(proposal).Rejection);
        Assert.Equal(SeatIdleReason.MatchEnded, prior.Bind("one").IdleReason);

        var rematch = new SeatAuthority(game, new ManualClock());
        var current = rematch.Bind("one").Lease!;
        Assert.NotEqual(prior.MatchId, rematch.MatchId);
        Assert.False(rematch.Revoke(oldSeat));
        Assert.Equal(ActionRejection.WrongSeat, current.Propose(proposal).Rejection);
        Assert.Equal(ActionStatus.Submitted, current.Propose(Proposal(current.ReadView()!, "ready")).Status);
        Assert.Equal(1, game.DispatchCount);
    }

    private static ActionProposal Proposal(SeatView view, string choiceId) =>
        new(view.Seat, view.Generation, view.Revision, Guid.NewGuid(), choiceId);

    private static (IndependentHarness Game, SeatAuthority Authority, SeatLease Lease) OpenSeat(
        DialoguePermission permission = DialoguePermission.Disabled, ManualClock? clock = null, IAgentRuntime? runtime = null)
    {
        var game = new IndependentHarness();
        var authority = new SeatAuthority(game, clock ?? new ManualClock());
        return (game, authority, authority.Bind("one", permission, runtime).Lease!);
    }

    private sealed class JsonRuntimeAdapter(Func<byte[], string> exchange) : IAgentRuntime
    {
        public ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var json = JsonSerializer.SerializeToUtf8Bytes(view, ConsumerJsonContext.Default.SeatView);
            return ValueTask.FromResult<ActionProposal?>(Proposal(view, exchange(json)));
        }
    }

    private sealed class RulesRuntime(string choiceId) : IAgentRuntime
    {
        public ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken) =>
            ValueTask.FromResult<ActionProposal?>(Proposal(view, choiceId));
    }

    private sealed class DeferredRuntime : IAgentRuntime
    {
        public TaskCompletionSource<ActionProposal?> Reply { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource CancellationObserved { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public SeatView? View { get; private set; }

        public async ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken)
        {
            View = view;
            using var registration = cancellationToken.Register(() => CancellationObserved.TrySetResult());
            return await Reply.Task;
        }
    }

    private sealed class ManualClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = Start;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class IndependentHarness : IGameHarness
    {
        public int ContractVersion => GameHarnessContract.Version;
        public int DispatchCount { get; private set; }
        public GameActionSubmission? LastSubmission { get; private set; }

        public long Revision { get; set; } = 1;
        public string Phase { get; set; } = "lobby";
        public SeatLifeState LifeState { get; set; } = SeatLifeState.Living;
        public bool AcceptDispatch { get; set; } = true;
        public bool ThrowAfterDispatch { get; set; }
        public Func<SeatAddress, SeatSnapshot>? Project { get; set; }

        public SeatSnapshot? ReadSeat(SeatAddress seat) => seat.SeatId is "one" or "two"
            ? Project?.Invoke(seat) ?? Snapshot(seat) : null;

        public SeatSnapshot Snapshot(SeatAddress seat) =>
            new(seat, Revision, Phase, "guest", LifeState, Deadline, [], [], [],
                [new ScopedAction(new LegalAction("ready", "Ready"), new SeatVisibility())]);

        public bool TrySubmit(GameActionSubmission submission)
        {
            if (!AcceptDispatch || submission.Revision != Revision || submission.Phase != Phase
                || submission.LifeState != LifeState || submission.Deadline != Deadline)
                return false;
            LastSubmission = submission;
            DispatchCount++;
            if (ThrowAfterDispatch)
                throw new IOException("Connection lost after dispatch");
            return true;
        }
    }
}

[JsonSerializable(typeof(SeatView))]
internal sealed partial class ConsumerJsonContext : JsonSerializerContext;
