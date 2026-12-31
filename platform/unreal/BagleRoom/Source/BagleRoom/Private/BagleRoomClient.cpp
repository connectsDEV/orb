#include "BagleRoomClient.h"
#include "RoomGate.h"
#include "RoomJson.h"
#include "RoomSocket.h"
#include "HAL/PlatformTime.h"
#include "Misc/Guid.h"

namespace
{
using namespace Bagle::Json;
constexpr auto Version = TEXT("bagle/room/v2");
constexpr double RequestTimeoutSeconds = 5.0;
constexpr double PollIntervalSeconds = 0.25;

enum class ECommand { None, Join, Resume, Observe, Snapshot, Claim, Action, Revoke, Leave, Poll };

const TCHAR* Op(ECommand Command)
{
    switch (Command)
    {
    case ECommand::Join: return TEXT("join");
    case ECommand::Resume: return TEXT("resume");
    case ECommand::Observe: return TEXT("observe");
    case ECommand::Snapshot: return TEXT("snapshot");
    case ECommand::Claim: return TEXT("claim");
    case ECommand::Action: return TEXT("action");
    case ECommand::Revoke: return TEXT("revoke");
    case ECommand::Leave: return TEXT("leave");
    case ECommand::Poll: return TEXT("poll");
    default: return TEXT("");
    }
}

bool ScopeMatches(const FObject& Object, const FBagleRoomBinding& Binding)
{
    return Fields(Object, {TEXT("projectId"), TEXT("buildId"), TEXT("roomId")}) &&
        Is(Object, TEXT("projectId"), Binding.ProjectId) && Is(Object, TEXT("buildId"), Binding.BuildId) && Is(Object, TEXT("roomId"), Binding.RoomId);
}

bool BindingMatches(const FBagleRoomBinding& A, const FBagleRoomBinding& B)
{
    return Same(A.ProjectId, B.ProjectId) && Same(A.BuildId, B.BuildId) && Same(A.RoomId, B.RoomId) &&
        Same(A.GameId, B.GameId) && Same(A.DefinitionVersion, B.DefinitionVersion);
}

FObject Scope(const FBagleRoomBinding& Binding)
{
    auto Data = New();
    Data->SetStringField(TEXT("projectId"), Binding.ProjectId);
    Data->SetStringField(TEXT("buildId"), Binding.BuildId);
    Data->SetStringField(TEXT("roomId"), Binding.RoomId);
    return Data;
}

FObject Selection(const FBagleRoomBinding& Binding)
{
    auto Data = New();
    Data->SetStringField(TEXT("gameId"), Binding.GameId);
    Data->SetStringField(TEXT("definitionVersion"), Binding.DefinitionVersion);
    return Data;
}

bool Id(const FString& Text) { return !Text.IsEmpty() && Text.Len() <= 4096 && FCString::Strlen(*Text) == Text.Len(); }

bool ErrorCode(const FString& Error)
{
    for (auto* Code : {TEXT("malformed"), TEXT("unsupported_version"), TEXT("unsupported_game"), TEXT("forbidden"),
        TEXT("expired"), TEXT("revoked"), TEXT("stale"), TEXT("conflict"), TEXT("unavailable"), TEXT("pending_effect"),
        TEXT("illegal_choice"), TEXT("already_acted"), TEXT("closed")}) if (Same(Error, Code)) return true;
    return false;
}

struct FEnvelope
{
    FObject Result;
    FString Error;
    int64 Epoch = 0, Sequence = 0, Time = 0;

    bool Read(const FValue& Value, const FBagleRoomBinding& Binding)
    {
        const auto O = Object(Value);
        if (!O) return false;
        const bool bError = O->HasField(TEXT("error"));
        const auto* Content = bError ? TEXT("error") : TEXT("result");
        if (O->HasField(TEXT("sequence")) || O->HasField(TEXT("epoch")))
        {
            if (!Fields(O, {TEXT("version"), TEXT("messageId"), TEXT("tick"), TEXT("serverTimeMs"), Content, TEXT("scope"), TEXT("epoch"), TEXT("sequence")}) ||
                !UInt(O, TEXT("epoch"), Epoch, 1) || !UInt(O, TEXT("sequence"), Sequence, 1)) return false;
        }
        else if (!bError || !(Fields(O, {TEXT("version"), TEXT("messageId"), TEXT("tick"), TEXT("serverTimeMs"), Content}) ||
            Fields(O, {TEXT("version"), TEXT("messageId"), TEXT("tick"), TEXT("serverTimeMs"), Content, TEXT("scope")}))) return false;
        int64 Tick;
        FString MessageId;
        if (!Is(O, TEXT("version"), Version) || !String(O, TEXT("messageId"), MessageId) || !UInt(O, TEXT("tick"), Tick) ||
            !UInt(O, TEXT("serverTimeMs"), Time) || (O->HasField(TEXT("scope")) && !ScopeMatches(Object(O, TEXT("scope")), Binding))) return false;
        if (bError) return String(O, Content, Error) && ErrorCode(Error);
        Result = Object(O, Content);
        return Result.IsValid();
    }
};

bool Authority(const FObject& O, FString& SeatId, int64& Generation)
{
    return Fields(O, {TEXT("seatId"), TEXT("generation")}) && String(O, TEXT("seatId"), SeatId) && UInt(O, TEXT("generation"), Generation, 1);
}

struct FView
{
    FBagleRoomProjection State;
    FArray Choices;

    bool Read(const FObject& O)
    {
        if (!Fields(O, {TEXT("public"), TEXT("private"), TEXT("choices"), TEXT("revision"), TEXT("deadlineMs"), TEXT("authority")}) ||
            !UInt(O, TEXT("revision"), State.Revision)) return false;
        const auto A = Value(O, TEXT("authority"));
        const auto D = Value(O, TEXT("deadlineMs"));
        const auto C = Value(O, TEXT("choices"));
        const auto P = Value(O, TEXT("private"));
        if ((A->Type != EJson::Null && !Authority(Object(A), State.SeatId, State.Generation)) ||
            (D->Type != EJson::Null && !UInt(O, TEXT("deadlineMs"), State.DeadlineMs)) || C->Type != EJson::Array ||
            (State.SeatId.IsEmpty() && (P->Type != EJson::Null || !C->AsArray().IsEmpty()))) return false;
        State.PublicJson = Print(Value(O, TEXT("public")));
        State.PrivateJson = Print(P);
        Choices = C->AsArray();
        for (const auto& Choice : Choices) State.Choices.Add(Print(Choice));
        State.bAvailable = true;
        return true;
    }
};

bool ReadOffer(const FObject& O, FBagleRoomOffer& Offer)
{
    return Fields(O, {TEXT("offerId"), TEXT("seatId"), TEXT("expiresAtMs")}) && String(O, TEXT("offerId"), Offer.OfferId) &&
        String(O, TEXT("seatId"), Offer.SeatId) && UInt(O, TEXT("expiresAtMs"), Offer.ExpiresAtMs);
}

bool ReadReceipt(const FObject& O, FBagleRoomReceipt& Receipt, bool bTerminal)
{
    return Fields(O, {TEXT("submissionId"), TEXT("status")}) && String(O, TEXT("submissionId"), Receipt.SubmissionId) &&
        String(O, TEXT("status"), Receipt.Status) && (Same(Receipt.Status, TEXT("applied")) || Same(Receipt.Status, TEXT("rejected")) ||
            (!bTerminal && Same(Receipt.Status, TEXT("proposed"))));
}

struct FDecisionIdentity
{
    FString Seat;
    int64 Generation, Revision;

    bool Matches(const FBagleRoomProjection& View) const
    {
        return Same(Seat, View.SeatId) && Generation == View.Generation && Revision == View.Revision;
    }
};

struct FDelivery
{
    TOptional<FView> View;
    TOptional<FBagleRoomOffer> Offer;
    TOptional<FBagleRoomReceipt> Receipt;

    bool Read(const FObject& O)
    {
        FString Name;
        if (!Fields(O, {TEXT("name"), TEXT("value")}) || !String(O, TEXT("name"), Name)) return false;
        if (Same(Name, TEXT("projection"))) { View.Emplace(); return View.GetValue().Read(Object(O, TEXT("value"))); }
        if (Same(Name, TEXT("offer"))) { Offer.Emplace(); return ReadOffer(Object(O, TEXT("value")), Offer.GetValue()); }
        if (Same(Name, TEXT("outcome"))) { Receipt.Emplace(); return ReadReceipt(Object(O, TEXT("value")), Receipt.GetValue(), true); }
        return true; // Unused game-defined directed events are not surfaced by this participant API.
    }
};
}

struct FBagleRoomSession
{
    EBagleRoomPhase Phase = EBagleRoomPhase::Disconnected;
    FString Endpoint, Member, Status = TEXT("Disconnected");
    FBagleRoomBinding Binding;
    TUniquePtr<FBagleRoomSocket> Socket;
    Bagle::RequestGate Requests;
    Bagle::DecisionGate Decisions;
    Bagle::Cursor Cursor;
    ECommand Command = ECommand::None;
    FView View;
    TArray<FBagleRoomOffer> Offers;
    TArray<FBagleRoomReceipt> Receipts;
    TOptional<FBagleRoomOffer> PendingOffer;
    TOptional<FDecisionIdentity> BlockedDecision;
    int64 ServerTime = -1;
    double ClockAnchor = 0, Sent = 0, NextPoll = 0;
    bool bObserve = false, bRefresh = false;

    int64 Now() const { return ServerTime < 0 ? -1 : ServerTime + int64((FPlatformTime::Seconds() - ClockAnchor) * 1000.0); }
    bool Joined() const { return Phase == EBagleRoomPhase::Joined; }
    bool Busy() const { return Phase == EBagleRoomPhase::Connecting || Requests.Busy(); }
    bool CanAct(int64 Ticket) const
    {
        const int64 Deadline = View.State.DeadlineMs < 0 ? MAX_int64 : View.State.DeadlineMs;
        return Joined() && !Busy() && Decisions.CanAct(Ticket, Now(), Deadline);
    }

    void SampleTime(int64 Time)
    {
        // The request started before the server stamped the delivery. Bias expiry earlier by transit time.
        if (Time + int64((FPlatformTime::Seconds() - Sent) * 1000.0) >= Now()) { ServerTime = Time; ClockAnchor = Sent; }
    }

    void ClearView()
    {
        View = {};
        Decisions.Consume();
        Offers.Reset();
        Receipts.Reset();
    }

    void Forget()
    {
        Member.Reset();
        Cursor = {};
        BlockedDecision.Reset();
    }

    void Lose(const TCHAR* Reason)
    {
        const bool bUncertain = Command == ECommand::Action || Command == ECommand::Join || Command == ECommand::Claim ||
            Command == ECommand::Revoke || Command == ECommand::Leave;
        Status = bUncertain ? FString::Printf(TEXT("%s: delivery unknown; not resent"), Op(Command)) : Reason;
        Phase = EBagleRoomPhase::Disconnected;
        Requests.Abandon();
        Command = ECommand::None;
        PendingOffer.Reset();
        bObserve = bRefresh = false;
        ServerTime = -1;
        ClearView();
        if (Socket) Socket->Stop();
    }

    bool Send(ECommand NewCommand, const FObject& Data)
    {
        if (!Socket || Socket->IsDone() || Busy()) return false;
        const auto Id = Requests.Begin();
        auto Frame = New();
        Frame->SetStringField(TEXT("id"), LexToString(uint64(Id)));
        if (NewCommand == ECommand::Poll) Frame->SetBoolField(TEXT("poll"), true);
        else
        {
            auto Request = New();
            Request->SetStringField(TEXT("version"), Version);
            Request->SetStringField(TEXT("op"), Op(NewCommand));
            Request->SetObjectField(TEXT("scope"), Scope(Binding));
            Request->SetObjectField(TEXT("data"), Data);
            Frame->SetObjectField(TEXT("request"), Request);
        }
        Sent = FPlatformTime::Seconds();
        Command = NewCommand;
        Socket->Send(Print(Frame));
        return true;
    }

    void SetView(FView&& NewView)
    {
        const auto& Old = View.State;
        auto& Fresh = NewView.State;
        const bool bSameSeat = Same(Old.SeatId, Fresh.SeatId) && Old.Generation == Fresh.Generation;
        if (!bSameSeat) Receipts.Reset();
        if (BlockedDecision.IsSet() && BlockedDecision.GetValue().Matches(Fresh))
        {
            Fresh.Choices.Reset();
            NewView.Choices.Reset();
        }
        bool bSameChoices = Old.Choices.Num() == Fresh.Choices.Num();
        for (int32 I = 0; bSameChoices && I < Old.Choices.Num(); ++I) bSameChoices = Same(Old.Choices[I], Fresh.Choices[I]);
        if (Fresh.Choices.IsEmpty()) Decisions.Consume();
        else if (Old.DecisionTicket && bSameSeat && bSameChoices && Old.Revision == Fresh.Revision && Old.DeadlineMs == Fresh.DeadlineMs)
            Fresh.DecisionTicket = Old.DecisionTicket;
        else Fresh.DecisionTicket = Decisions.Publish();
        View = MoveTemp(NewView);
    }

    void AddOffer(FBagleRoomOffer&& Offer)
    {
        Offers.RemoveAll([&](const auto& Existing) { return Same(Existing.OfferId, Offer.OfferId); });
        if (Offer.ExpiresAtMs > Now()) Offers.Add(MoveTemp(Offer));
    }

    void AddReceipt(FBagleRoomReceipt&& Receipt)
    {
        if (View.State.SeatId.IsEmpty()) return;
        if (auto* Previous = Receipts.FindByPredicate([&](const auto& Entry) { return Same(Entry.SubmissionId, Receipt.SubmissionId); }))
        {
            if (Same(Previous->Status, TEXT("proposed"))) Previous->Status = MoveTemp(Receipt.Status);
            return;
        }
        if (Receipts.Num() == 32) Receipts.RemoveAt(0);
        Receipts.Add(MoveTemp(Receipt));
    }

    bool ParseDeliveries(const FArray& Messages, int32 Count, Bagle::Cursor& Updated, TArray<FDelivery>& Events,
        const FEnvelope* ResumeReply, int64& Time) const
    {
        for (int32 I = 0; I < Count; ++I)
        {
            FEnvelope E;
            if (!E.Read(Messages[I], Binding) || !E.Result ||
                (ResumeReply && (E.Epoch != ResumeReply->Epoch || E.Sequence != ResumeReply->Sequence - Count + I)) ||
                !Updated.Accept(ResumeReply && I == 0 ? Bagle::Delivery::NewConnection : Bagle::Delivery::Next, E.Epoch, E.Sequence) ||
                !Events.AddDefaulted_GetRef().Read(E.Result)) return false;
            Time = FMath::Max(Time, E.Time);
        }
        return true;
    }

    void ApplyEvents(TArray<FDelivery>& Events, bool bMembership)
    {
        if (!bMembership)
            for (auto& Event : Events) if (Event.View.IsSet()) SetView(MoveTemp(Event.View.GetValue()));
        for (auto& Event : Events)
        {
            if (Event.Offer.IsSet() && !bMembership) AddOffer(MoveTemp(Event.Offer.GetValue()));
            if (Event.Receipt.IsSet()) AddReceipt(MoveTemp(Event.Receipt.GetValue()));
        }
    }

    bool Receive(const FString& Text)
    {
        FObject Frame;
        if (!Parse(Text, Frame)) return false;
        if (Phase == EBagleRoomPhase::Connecting)
        {
            if (!Fields(Frame, {TEXT("op")}) || !Is(Frame, TEXT("op"), TEXT("authenticated"))) return false;
            Phase = EBagleRoomPhase::Authenticated;
            Status = TEXT("Authenticated");
            return true;
        }
        const auto Id = Requests.Current();
        if (!Id || !Fields(Frame, {TEXT("id"), TEXT("messages")}) || !Is(Frame, TEXT("id"), LexToString(uint64(Id)))) return false;
        const auto Batch = Value(Frame, TEXT("messages"));
        if (Batch->Type != EJson::Array) return false;
        const auto& Messages = Batch->AsArray();
        Bagle::Cursor Updated = Cursor;
        int64 Time = -1;
        TArray<FDelivery> Events;
        const ECommand Completed = Command;
        if (Completed == ECommand::Poll)
        {
            if (!ParseDeliveries(Messages, Messages.Num(), Updated, Events, nullptr, Time)) return false;
            if (Time >= 0) SampleTime(Time);
            Cursor = Updated;
            ApplyEvents(Events, false);
        }
        else
        {
            FEnvelope Reply;
            if (Messages.IsEmpty() || !Reply.Read(Messages.Last(), Binding)) return false;
            const bool bMembership = Completed == ECommand::Join || Completed == ECommand::Resume;
            const int32 PushCount = Messages.Num() - 1;
            if (PushCount && (Completed != ECommand::Resume || !Reply.Result ||
                !ParseDeliveries(Messages, PushCount, Updated, Events, &Reply, Time))) return false;
            if (Reply.Epoch && !Updated.Accept(bMembership && !PushCount ? Bagle::Delivery::NewConnection :
                Completed == ECommand::Snapshot && Reply.Result ? Bagle::Delivery::Snapshot : Bagle::Delivery::Next, Reply.Epoch, Reply.Sequence)) return false;
            if (Reply.Result && !Success(Completed, Reply, Events)) return false;
            if (!Reply.Error.IsEmpty()) Failure(Completed, Reply.Error);
            if (Phase != EBagleRoomPhase::Disconnected)
            {
                Cursor = Updated;
                SampleTime(FMath::Max(Time, Reply.Time));
            }
        }
        Requests.Complete(Id);
        Command = ECommand::None;
        PendingOffer.Reset();
        NextPoll = FPlatformTime::Seconds() + PollIntervalSeconds;
        return true;
    }

    bool Success(ECommand Completed, const FEnvelope& Reply, TArray<FDelivery>& Events)
    {
        const auto& R = Reply.Result;
        if (Completed == ECommand::Join || Completed == ECommand::Resume)
        {
            FView Fresh;
            FString NewMember;
            if (!Fields(R, {TEXT("gameId"), TEXT("definitionVersion"), TEXT("memberId"), TEXT("projection"), TEXT("offers")}) ||
                !Is(R, TEXT("gameId"), Binding.GameId) || !Is(R, TEXT("definitionVersion"), Binding.DefinitionVersion) ||
                !String(R, TEXT("memberId"), NewMember) || (Completed == ECommand::Resume && !Same(NewMember, Member)) ||
                !Fresh.Read(Object(R, TEXT("projection"))) || (Completed == ECommand::Join && !Fresh.State.SeatId.IsEmpty())) return false;
            const auto List = Value(R, TEXT("offers"));
            if (List->Type != EJson::Array) return false;
            TArray<FBagleRoomOffer> NewOffers;
            for (const auto& Item : List->AsArray()) if (!ReadOffer(Object(Item), NewOffers.AddDefaulted_GetRef())) return false;
            Member = MoveTemp(NewMember);
            Phase = EBagleRoomPhase::Joined;
            SetView(MoveTemp(Fresh));
            Offers = MoveTemp(NewOffers);
            ApplyEvents(Events, true);
            Status = Completed == ECommand::Join ? TEXT("Joined as spectator") : TEXT("Resumed without resending actions");
            return true;
        }
        if (Completed == ECommand::Observe || Completed == ECommand::Snapshot)
        {
            FView Fresh;
            if (!Fresh.Read(R)) return false;
            SetView(MoveTemp(Fresh));
            if (Completed == ECommand::Observe) bObserve = true;
            return true;
        }
        if (Completed == ECommand::Claim)
        {
            FString Seat;
            int64 Generation;
            if (!PendingOffer.IsSet() || !Authority(R, Seat, Generation) || !Same(Seat, PendingOffer.GetValue().SeatId)) return false;
            Offers.Reset(); // Claim invalidates all outstanding offers to this member.
            bRefresh = true;
            Status = TEXT("Seat claimed; refreshing authority");
            return true;
        }
        if (Completed == ECommand::Action)
        {
            FBagleRoomReceipt Receipt;
            if (!ReadReceipt(R, Receipt, false)) return false;
            AddReceipt(MoveTemp(Receipt));
            Status = TEXT("Action receipt received");
            return true;
        }
        if (Completed == ECommand::Revoke)
        {
            FString Result;
            if (!Fields(R, {TEXT("status")}) || !String(R, TEXT("status"), Result) ||
                !(Same(Result, TEXT("vacant")) || Same(Result, TEXT("draining")))) return false;
            bRefresh = true;
            Status = TEXT("Seat withdrawn: ") + Result;
            return true;
        }
        if (Completed != ECommand::Leave || !Fields(R, {})) return false;
        Command = ECommand::None;
        Forget();
        Lose(TEXT("Left room"));
        return true;
    }

    void Failure(ECommand Completed, const FString& Error)
    {
        const auto FailureStatus = FString::Printf(TEXT("%s: %s"), Op(Completed), *Error);
        if (Same(Error, TEXT("closed")) || Same(Error, TEXT("forbidden")) || Same(Error, TEXT("unavailable")) ||
            Completed == ECommand::Resume || Completed == ECommand::Leave)
        {
            if (!Same(Error, TEXT("unavailable"))) Command = ECommand::None;
            Lose(*FailureStatus);
            return;
        }
        if (Completed == ECommand::Claim && PendingOffer.IsSet() && Same(Error, TEXT("expired")))
            Offers.RemoveAll([&](const auto& Offer) { return Same(Offer.OfferId, PendingOffer.GetValue().OfferId); });
        if (Joined() && (Same(Error, TEXT("revoked")) || Same(Error, TEXT("stale")) || Completed == ECommand::Revoke))
        {
            ClearView();
            bRefresh = true;
        }
        Status = FailureStatus;
    }

    void Tick()
    {
        if (!Socket) return;
        const double Local = FPlatformTime::Seconds();
        if (Phase != EBagleRoomPhase::Disconnected)
        {
            FString Text;
            if (Busy() && Local - Sent >= RequestTimeoutSeconds) Lose(TEXT("Connection timed out"));
            else if (Socket->Receive(Text))
            {
                if (!Receive(Text)) Lose(TEXT("Invalid or out-of-order gateway reply"));
            }
            else if (Socket->IsDone()) Lose(TEXT("Connection lost or interrupted"));
        }
        if (Phase == EBagleRoomPhase::Disconnected)
        {
            if (Socket->IsDone()) Socket.Reset();
            return;
        }
        if (!Joined()) return;
        const int64 Time = Now();
        Offers.RemoveAll([Time](const auto& Offer) { return Offer.ExpiresAtMs <= Time; });
        if (View.State.DeadlineMs >= 0 && Time >= View.State.DeadlineMs)
        {
            Decisions.Consume();
            View.State.DecisionTicket = 0;
            View.Choices.Reset();
            View.State.Choices.Reset();
        }
        if (bRefresh && Send(ECommand::Snapshot, New())) bRefresh = false;
        else if (!bRefresh && bObserve && Local >= NextPoll) Send(ECommand::Poll, nullptr);
    }
};

UBagleRoomClient::UBagleRoomClient() : Session(MakeUnique<FBagleRoomSession>())
{
    PrimaryComponentTick.bCanEverTick = true;
    PrimaryComponentTick.bTickEvenWhenPaused = true;
}
UBagleRoomClient::~UBagleRoomClient() = default;
void UBagleRoomClient::EndPlay(const EEndPlayReason::Type Reason) { Disconnect(); Super::EndPlay(Reason); }
void UBagleRoomClient::BeginDestroy() { Session.Reset(); Super::BeginDestroy(); }
void UBagleRoomClient::TickComponent(float DeltaTime, ELevelTick TickType, FActorComponentTickFunction* Tick)
{
    Super::TickComponent(DeltaTime, TickType, Tick);
    Session->Tick();
}

bool UBagleRoomClient::Connect(const FString& Endpoint, const FString& ParticipantCredential, const FBagleRoomBinding& Binding)
{
    auto& S = *Session;
    FBagleSocketAddress Address;
    if (S.Socket || !Id(ParticipantCredential) || !Id(Binding.ProjectId) || !Id(Binding.BuildId) || !Id(Binding.RoomId) ||
        !Id(Binding.GameId) || !Id(Binding.DefinitionVersion) || !FBagleSocketAddress::Parse(Endpoint, Address) ||
        (!S.Member.IsEmpty() && (!Same(S.Endpoint, Endpoint) || !BindingMatches(S.Binding, Binding)))) return false;
    auto Socket = MakeUnique<FBagleRoomSocket>(MoveTemp(Address));
    if (!Socket->Start()) return false;
    S.Socket = MoveTemp(Socket);
    S.Binding = Binding;
    S.Endpoint = Endpoint;
    S.Sent = FPlatformTime::Seconds();
    S.Phase = EBagleRoomPhase::Connecting;
    S.Status = TEXT("Connecting");
    auto Auth = New();
    Auth->SetStringField(TEXT("op"), TEXT("authenticate"));
    Auth->SetStringField(TEXT("token"), ParticipantCredential);
    S.Socket->Send(Print(Auth));
    return true;
}

bool UBagleRoomClient::Join(const FString& Admission)
{
    auto& S = *Session;
    if (S.Phase != EBagleRoomPhase::Authenticated || !S.Member.IsEmpty() || !Id(Admission)) return false;
    auto Data = Selection(S.Binding);
    Data->SetStringField(TEXT("admission"), Admission);
    return S.Send(ECommand::Join, Data);
}

bool UBagleRoomClient::Resume()
{
    auto& S = *Session;
    if (S.Phase != EBagleRoomPhase::Authenticated || S.Member.IsEmpty()) return false;
    auto Data = Selection(S.Binding);
    Data->SetStringField(TEXT("memberId"), S.Member);
    Data->SetField(TEXT("after"), MakeShared<FJsonValueNull>()); // Request a fresh cut instead of replaying old projections.
    return S.Send(ECommand::Resume, Data);
}

bool UBagleRoomClient::Observe() { return Session->Joined() && Session->Send(ECommand::Observe, New()); }
bool UBagleRoomClient::Snapshot() { return Session->Joined() && Session->Send(ECommand::Snapshot, New()); }

bool UBagleRoomClient::Claim(const FString& OfferId)
{
    auto& S = *Session;
    if (!S.Joined() || !S.View.State.SeatId.IsEmpty()) return false;
    const auto* Target = S.Offers.FindByPredicate([&](const auto& Offer)
        { return Same(OfferId, Offer.OfferId) && Offer.ExpiresAtMs > S.Now(); });
    if (!Target) return false;
    auto Data = New();
    Data->SetStringField(TEXT("offerId"), Target->OfferId);
    if (!S.Send(ECommand::Claim, Data)) return false;
    S.PendingOffer.Emplace(*Target);
    return true;
}

bool UBagleRoomClient::Action(int64 DecisionTicket, int32 ChoiceIndex)
{
    auto& S = *Session;
    if (!S.CanAct(DecisionTicket) || !S.View.Choices.IsValidIndex(ChoiceIndex)) return false;
    auto& View = S.View.State;
    auto Data = New();
    Data->SetStringField(TEXT("seatId"), View.SeatId);
    Data->SetNumberField(TEXT("generation"), View.Generation);
    Data->SetNumberField(TEXT("revision"), View.Revision);
    Data->SetStringField(TEXT("key"), FGuid::NewGuid().ToString(EGuidFormats::Digits));
    Data->SetField(TEXT("choice"), S.View.Choices[ChoiceIndex]);
    if (!S.Send(ECommand::Action, Data)) return false;
    S.BlockedDecision.Emplace(FDecisionIdentity{View.SeatId, View.Generation, View.Revision});
    S.Decisions.Consume();
    S.View.Choices.Reset();
    View.Choices.Reset();
    View.DecisionTicket = 0;
    return true;
}

bool UBagleRoomClient::Revoke()
{
    auto& S = *Session;
    if (!S.Joined() || S.View.State.SeatId.IsEmpty()) return false;
    auto Data = New();
    Data->SetStringField(TEXT("seatId"), S.View.State.SeatId);
    Data->SetNumberField(TEXT("generation"), S.View.State.Generation);
    if (!S.Send(ECommand::Revoke, Data)) return false;
    S.ClearView();
    return true;
}

bool UBagleRoomClient::Leave()
{
    if (!Session->Joined() || !Session->Send(ECommand::Leave, New())) return false;
    Session->ClearView();
    return true;
}

void UBagleRoomClient::Disconnect()
{
    if (Session && Session->Phase != EBagleRoomPhase::Disconnected) Session->Lose(TEXT("Disconnected; room membership retained"));
}

bool UBagleRoomClient::ForgetMembership()
{
    if (Session->Phase != EBagleRoomPhase::Disconnected) return false;
    Session->Forget();
    return true;
}

EBagleRoomPhase UBagleRoomClient::GetPhase() const { return Session->Phase; }
bool UBagleRoomClient::IsBusy() const { return Session->Busy(); }
bool UBagleRoomClient::CanAct(int64 Ticket) const { return Session->CanAct(Ticket); }
FString UBagleRoomClient::GetMemberId() const { return Session->Member; }
FString UBagleRoomClient::GetStatus() const { return Session->Status; }
FBagleRoomProjection UBagleRoomClient::GetProjection() const { return Projection(); }
TArray<FBagleRoomOffer> UBagleRoomClient::GetOffers() const { return Offers(); }
TArray<FBagleRoomReceipt> UBagleRoomClient::GetReceipts() const { return Receipts(); }
const FBagleRoomProjection& UBagleRoomClient::Projection() const { return Session->View.State; }
const TArray<FBagleRoomOffer>& UBagleRoomClient::Offers() const { return Session->Offers; }
const TArray<FBagleRoomReceipt>& UBagleRoomClient::Receipts() const { return Session->Receipts; }
