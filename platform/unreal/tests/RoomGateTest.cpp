#include "RoomGate.h"
#include <cassert>

using namespace Bagle;

int main()
{
    RequestGate Gate;
    const auto First = Gate.Begin();
    assert(First != 0);
    assert(Gate.Begin() == 0); // Cannot dispatch another request while delivery is uncertain.
    assert(!Gate.Complete(First + 1));
    assert(Gate.Busy());
    Gate.Abandon();
    const auto Second = Gate.Begin();
    assert(Second != First);
    assert(!Gate.Complete(First)); // An old response cannot complete a new request.
    assert(Gate.Complete(Second));

    Cursor Stream;
    assert(Stream.Accept(Delivery::NewConnection, 1, 1));
    assert(Stream.Accept(Delivery::Next, 1, 2));
    assert(!Stream.Accept(Delivery::Next, 1, 4));
    assert(!Stream.Accept(Delivery::Next, 2, 3));
    assert(Stream.Accept(Delivery::Snapshot, 1, 4));
    assert(!Stream.Accept(Delivery::Snapshot, 1, 3));
    assert(!Stream.Accept(Delivery::NewConnection, 2, 1)); // Reconnect never restarts the member's sequence.
    assert(!Stream.Accept(Delivery::NewConnection, 2, 4)); // A new epoch cannot repeat the last sequence either.
    assert(Stream.Accept(Delivery::NewConnection, 2, 9));
    assert(!Stream.Accept(Delivery::Next, 1, 10));
    assert(Stream.Accept(Delivery::Next, 2, 10));
    assert(!Stream.Accept(Delivery::NewConnection, 2, 11));

    Cursor NewMember;
    assert(!NewMember.Accept(Delivery::Snapshot, 0, 1));
    assert(NewMember.Accept(Delivery::NewConnection, 1, 1)); // Only a new membership resets the sequence.

    DecisionGate Decision;
    const auto TurnOne = Decision.Publish();
    assert(Decision.CanAct(TurnOne, 2999, 3000));
    assert(!Decision.CanAct(TurnOne, 3000, 3000));
    Decision.Consume();
    assert(!Decision.CanAct(TurnOne, 2999, 3000));
    const auto TurnTwo = Decision.Publish();
    assert(!Decision.CanAct(TurnOne, 3010, 6000));
    assert(Decision.CanAct(TurnTwo, 3010, 6000));
    Decision.Consume(); // Disconnect, revoke or dispatch all remove the old affordance.
    assert(!Decision.CanAct(TurnTwo, 3010, 6000));
}
