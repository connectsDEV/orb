#pragma once

#include <cstdint>

namespace Bagle
{
class RequestGate
{
public:
    std::uint64_t Begin() { return Pending ? 0 : (Pending = ++Last); }
    bool Complete(std::uint64_t Id)
    {
        if (!Pending || Pending != Id) return false;
        Abandon();
        return true;
    }
    void Abandon() { Pending = 0; }
    std::uint64_t Current() const { return Pending; }
    bool Busy() const { return Pending != 0; }
private:
    std::uint64_t Last = 0, Pending = 0;
};

enum class Delivery { NewConnection, Snapshot, Next };

struct Cursor
{
    std::int64_t Epoch = 0, Sequence = 0;

    bool Accept(Delivery Mode, std::int64_t NewEpoch, std::int64_t NewSequence)
    {
        if (NewEpoch <= 0 || NewSequence <= 0 ||
            (Mode == Delivery::NewConnection ? NewEpoch <= Epoch :
                NewEpoch != Epoch || NewSequence <= Sequence ||
                (Mode == Delivery::Next && NewSequence != Sequence + 1))) return false;
        Epoch = NewEpoch;
        Sequence = NewSequence;
        return true;
    }
};

class DecisionGate
{
public:
    std::int64_t Publish() { return Active = ++Last; }
    void Consume() { Active = 0; }
    bool CanAct(std::int64_t Ticket, std::int64_t Now, std::int64_t Deadline) const
    {
        return Active > 0 && Ticket == Active && Now >= 0 && Now < Deadline;
    }
private:
    std::int64_t Last = 0, Active = 0;
};
}
