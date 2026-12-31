#pragma once

#include "CoreMinimal.h"
#include "Containers/Queue.h"
#include "HAL/Runnable.h"
#include <atomic>

class FEvent;
class FRunnableThread;

struct FBagleSocketAddress
{
    FString Host;
    FString Path;
    uint16 Port = 0;
    static bool Parse(const FString& Url, FBagleSocketAddress& Out);
};

// WinHTTP handles stay on the worker. The game thread only exchanges bounded text frames.
class FBagleRoomSocket final : public FRunnable
{
public:
    explicit FBagleRoomSocket(FBagleSocketAddress Address);
    ~FBagleRoomSocket();
    bool Start();
    void Send(FString Message);
    bool Receive(FString& Message) { return Incoming.Dequeue(Message); }
    bool IsDone() const { return Done.load(); }
    uint32 Run() override;
    void Stop() override;
private:
    bool Exchange();
    FBagleSocketAddress Address;
    FEvent* Ready;
    FRunnableThread* Thread = nullptr;
    TQueue<FString, EQueueMode::Spsc> Outgoing, Incoming;
    std::atomic<bool> Stopped{false}, Done{false};
};
