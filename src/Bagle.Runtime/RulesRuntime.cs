using Bagle.Sdk;

namespace Bagle.Runtime;

/// <summary>A stateless, offline player. It favors one end of the ordered legal choices.</summary>
public sealed class RulesRuntime(bool preferLast = false, TimeProvider? clock = null) : IAgentRuntime
{
    public ValueTask<ActionProposal?> DecideAsync(SeatView view, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (view.LegalActions.Count == 0 || view.Deadline <= (clock ?? TimeProvider.System).GetUtcNow())
            return ValueTask.FromResult<ActionProposal?>(null);
        var choice = view.LegalActions[preferLast ? view.LegalActions.Count - 1 : 0];
        return ValueTask.FromResult<ActionProposal?>(new(view.Seat, view.Generation, view.Revision,
            Guid.NewGuid(), choice.ChoiceId));
    }
}
