#include "BeaconSampleHUD.h"
#include "BagleRoomClient.h"
#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"
#include "Engine/GameViewportClient.h"
#include "Engine/World.h"
#include "GameFramework/PlayerController.h"
#include "Misc/Attribute.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include "Widgets/Input/SButton.h"
#include "Widgets/Input/SEditableTextBox.h"
#include "Widgets/Layout/SBorder.h"
#include "Widgets/Layout/SScrollBox.h"
#include "Widgets/SBoxPanel.h"
#include "Widgets/SOverlay.h"
#include "Widgets/Text/STextBlock.h"
#include <initializer_list>

namespace
{
bool Same(const FString& A, const FString& B) { return A.Equals(B, ESearchCase::CaseSensitive); }

bool SameChoices(const TArray<FString>& A, const TArray<FString>& B)
{
    if (A.Num() != B.Num()) return false;
    for (int32 I = 0; I < A.Num(); ++I) if (!Same(A[I], B[I])) return false;
    return true;
}

bool HasFields(const TSharedPtr<FJsonObject>& Object, std::initializer_list<const TCHAR*> Fields)
{
    if (!Object || Object->Values.Num() != int32(Fields.size())) return false;
    for (const auto& Entry : Object->Values)
    {
        bool bFound = false;
        for (const auto* Field : Fields) if (Same(Entry.Key, Field)) { bFound = true; break; }
        if (!bFound) return false;
    }
    return true;
}

bool BoundedInteger(const TSharedPtr<FJsonObject>& Object, const TCHAR* Key, int32 Min, int32 Max, int32& Out)
{
    const auto Value = Object->TryGetField(Key);
    if (!Value || Value->Type != EJson::Number) return false;
    const double Number = Value->AsNumber();
    if (!(Number >= Min && Number <= Max) || Number != int32(Number)) return false;
    Out = int32(Number);
    return true;
}

bool BoundedString(const TSharedPtr<FJsonObject>& Object, const TCHAR* Key, int32 Max, FString& Out)
{
    const auto Value = Object->TryGetField(Key);
    if (!Value || Value->Type != EJson::String) return false;
    Out = Value->AsString();
    return Out.Len() <= Max;
}

bool ReadBoard(const FString& Json, FText& Board)
{
    TSharedPtr<FJsonObject> Object;
    int32 Cell, Turn, ResolvedTurn;
    FString Left, Right, Winner;
    if (!FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Json), Object) ||
        !HasFields(Object, {TEXT("position"), TEXT("turn"), TEXT("resolvedTurn"), TEXT("L"), TEXT("R"), TEXT("winner")}) ||
        !BoundedInteger(Object, TEXT("position"), 0, 8, Cell) ||
        !BoundedInteger(Object, TEXT("turn"), 1, 15, Turn) ||
        !BoundedInteger(Object, TEXT("resolvedTurn"), 0, 15, ResolvedTurn) ||
        !BoundedString(Object, TEXT("L"), 64, Left) || !BoundedString(Object, TEXT("R"), 64, Right)) return false;
    const auto Result = Object->TryGetField(TEXT("winner"));
    if (!Result) return false;
    if (Result->Type == EJson::Null) Winner = TEXT("in play");
    else if (!BoundedString(Object, TEXT("winner"), 3, Winner) ||
        !(Same(Winner, TEXT("L")) || Same(Winner, TEXT("R")) || Same(Winner, TEXT("tie")))) return false;

    FString Lane;
    for (int32 I = 0; I < 9; ++I) Lane += I == Cell ? TEXT("[ * ] ") : TEXT("[   ] ");
    Board = FText::FromString(FString::Printf(TEXT("%s\nCell %d / turn %d / resolved %d\nL: %s    R: %s\nWinner: %s"),
        *Lane, Cell, Turn, ResolvedTurn, *Left, *Right, *Winner));
    return true;
}

bool ReadPrivate(const FString& Json, FString& RecordedIntent)
{
    RecordedIntent.Reset();
    if (Same(Json, TEXT("null"))) return true;
    TSharedPtr<FJsonObject> Object;
    int32 Distance;
    if (!FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Json), Object) ||
        !HasFields(Object, {TEXT("distanceToHome"), TEXT("intent")}) ||
        !BoundedInteger(Object, TEXT("distanceToHome"), 0, 8, Distance)) return false;
    const auto Intent = Object->TryGetField(TEXT("intent"));
    if (!Intent) return false;
    if (Intent->Type == EJson::Null) return true;
    if (Intent->Type != EJson::Object) return false;
    const auto& Record = Intent->AsObject();
    FString Choice, Status, SubmissionId;
    if (!HasFields(Record, {TEXT("submissionId"), TEXT("choice"), TEXT("status")}) ||
        !BoundedString(Record, TEXT("submissionId"), 256, SubmissionId) || SubmissionId.IsEmpty() ||
        !BoundedString(Record, TEXT("choice"), 4, Choice) || !(Same(Choice, TEXT("push")) || Same(Choice, TEXT("hold"))) ||
        !BoundedString(Record, TEXT("status"), 7, Status) || !Same(Status, TEXT("applied"))) return false;
    RecordedIntent = TEXT("   Your recorded intent: ") + Choice;
    return true;
}

bool ReadChoices(const TArray<FString>& Choices, int32& Push, int32& Hold)
{
    Push = Hold = INDEX_NONE;
    if (Choices.Num() > 2) return false;
    for (int32 I = 0; I < Choices.Num(); ++I)
    {
        if (Same(Choices[I], TEXT("\"push\"")) && Push == INDEX_NONE) Push = I;
        else if (Same(Choices[I], TEXT("\"hold\"")) && Hold == INDEX_NONE) Hold = I;
        else return false;
    }
    return true;
}
}

ABeaconSampleHUD::ABeaconSampleHUD()
{
    Room = CreateDefaultSubobject<UBagleRoomClient>(TEXT("RoomParticipant"));
    PrimaryActorTick.bCanEverTick = true;
    PrimaryActorTick.bTickEvenWhenPaused = true;
}

TSharedRef<SWidget> ABeaconSampleHUD::MakeField(TSharedPtr<SEditableTextBox>& Field, const TCHAR* Hint, bool bSecret)
{
    return SAssignNew(Field, SEditableTextBox).HintText(FText::FromString(Hint)).IsPassword(bSecret);
}

TSharedRef<SWidget> ABeaconSampleHUD::MakeButton(const TCHAR* Label, EButton Button)
{
    return SNew(SButton).Text(FText::FromString(Label))
        .IsEnabled(TAttribute<bool>::Create(TAttribute<bool>::FGetter::CreateUObject(this, &ABeaconSampleHUD::Allows, Button)))
        .OnClicked(FOnClicked::CreateUObject(this, &ABeaconSampleHUD::Press, Button));
}

void ABeaconSampleHUD::BeginPlay()
{
    Super::BeginPlay();
    auto* Player = GetOwningPlayerController();
    auto* Viewport = GetWorld()->GetGameViewport();
    if (!Player || !Player->IsLocalController() || !Viewport) return;
    Panel = SNew(SOverlay)
        + SOverlay::Slot().HAlign(HAlign_Center).VAlign(VAlign_Fill).Padding(12)
        [
            SNew(SBorder).Padding(12)
            [
                SNew(SScrollBox)
                + SScrollBox::Slot()
                [
                    SNew(SVerticalBox)
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[SNew(STextBlock).Text(FText::FromString(TEXT("Beacon 2.1 / Room v2")))]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[MakeField(Endpoint, TEXT("Approved secure WebSocket endpoint"))]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[MakeField(Credential, TEXT("Fresh participant credential"), true)]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[MakeField(Project, TEXT("Project ID"))]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[MakeField(Build, TEXT("Build ID"))]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[MakeField(Match, TEXT("Room ID"))]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[MakeField(Admission, TEXT("Admission for a first join"), true)]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [
                        SNew(SHorizontalBox)
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Connect"), EButton::Connect)]
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Join / resume"), EButton::JoinResume)]
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Disconnect"), EButton::Disconnect)]
                    ]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this] { return FText::FromString(Room->GetStatus()); })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this] { return FText::FromString(ActionStatus); })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this]
                    {
                        if (!Room->Projection().bAvailable) return FText::FromString(TEXT("Board unavailable"));
                        return IsCurrentProjectionValid() ? Board : FText::FromString(TEXT("Invalid or updating Beacon projection"));
                    })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this]
                    {
                        const auto& View = Room->Projection();
                        if (!IsCurrentProjectionValid()) return FText::GetEmpty();
                        if (View.SeatId.IsEmpty()) return FText::FromString(TEXT("Spectating"));
                        return FText::FromString(FString::Printf(TEXT("Your seat: %s #%lld%s"), *View.SeatId, View.Generation, *Intent));
                    })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this]
                    {
                        const auto& Receipts = Room->Receipts();
                        if (Receipts.IsEmpty()) return FText::GetEmpty();
                        const auto& Receipt = Receipts.Last();
                        return FText::FromString(FString::Printf(TEXT("Intent receipt %s: %s (movement resolves at cutoff)"),
                            *Receipt.SubmissionId.Left(8), *Receipt.Status));
                    })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this]
                    {
                        const auto& Offers = Room->Offers();
                        return Offers.IsEmpty() ? FText::GetEmpty() : FText::FromString(TEXT("Offered seat: ") + Offers[0].SeatId);
                    })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [
                        SNew(SHorizontalBox)
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Claim"), EButton::Claim)]
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Push"), EButton::Push)]
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Hold"), EButton::Hold)]
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Withdraw seat"), EButton::Revoke)]
                    ]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [
                        SNew(SHorizontalBox)
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Leave room"), EButton::Leave)]
                        + SHorizontalBox::Slot().AutoWidth().Padding(2)[MakeButton(TEXT("Forget local membership"), EButton::Forget)]
                    ]
                ]
            ]
        ];
    Viewport->AddViewportWidgetForPlayer(Player->GetLocalPlayer(), Panel.ToSharedRef(), 10);
    Player->SetInputMode(FInputModeGameAndUI());
    Player->SetShowMouseCursor(true);
}

void ABeaconSampleHUD::EndPlay(const EEndPlayReason::Type Reason)
{
    if (Panel)
        if (auto* Player = GetOwningPlayerController())
            if (auto* Viewport = GetWorld()->GetGameViewport()) Viewport->RemoveViewportWidgetForPlayer(Player->GetLocalPlayer(), Panel.ToSharedRef());
    Panel.Reset();
    Room->Disconnect();
    Super::EndPlay(Reason);
}

bool ABeaconSampleHUD::Allows(EButton Button) const
{
    const auto Phase = Room->GetPhase();
    if (Button == EButton::Connect) return Phase == EBagleRoomPhase::Disconnected;
    if (Button == EButton::Disconnect) return Phase != EBagleRoomPhase::Disconnected;
    if (Button == EButton::Forget) return Phase == EBagleRoomPhase::Disconnected && !Room->GetMemberId().IsEmpty();
    if (Room->IsBusy()) return false;
    if (Button == EButton::JoinResume) return Phase == EBagleRoomPhase::Authenticated;
    if (Phase != EBagleRoomPhase::Joined) return false;
    switch (Button)
    {
    case EButton::Claim: return IsCurrentProjectionValid() && Room->Projection().SeatId.IsEmpty() && !Room->Offers().IsEmpty();
    case EButton::Push: return PushIndex != INDEX_NONE && IsCurrentProjectionValid() && Room->CanAct(RenderedTicket);
    case EButton::Hold: return HoldIndex != INDEX_NONE && IsCurrentProjectionValid() && Room->CanAct(RenderedTicket);
    case EButton::Revoke: return !Room->Projection().SeatId.IsEmpty();
    case EButton::Leave: return true;
    default: return false;
    }
}

FReply ABeaconSampleHUD::Press(EButton Button)
{
    if (!Allows(Button)) return FReply::Handled();
    bool bSent = false;
    switch (Button)
    {
    case EButton::Connect:
    {
        FBagleRoomBinding Binding;
        Binding.ProjectId = Project->GetText().ToString();
        Binding.BuildId = Build->GetText().ToString();
        Binding.RoomId = Match->GetText().ToString();
        Binding.GameId = TEXT("beacon");
        Binding.DefinitionVersion = TEXT("2.1");
        bSent = Room->Connect(Endpoint->GetText().ToString(), Credential->GetText().ToString(), Binding);
        Credential->SetText(FText::GetEmpty());
        break;
    }
    case EButton::JoinResume:
        if (!Room->GetMemberId().IsEmpty()) bSent = Room->Resume();
        else
        {
            bSent = Room->Join(Admission->GetText().ToString());
            Admission->SetText(FText::GetEmpty());
        }
        break;
    case EButton::Disconnect:
        Room->Disconnect();
        Credential->SetText(FText::GetEmpty());
        Admission->SetText(FText::GetEmpty());
        bSent = true;
        break;
    case EButton::Claim: bSent = Room->Claim(Room->Offers()[0].OfferId); break;
    case EButton::Push: bSent = Room->Action(RenderedTicket, PushIndex); break;
    case EButton::Hold: bSent = Room->Action(RenderedTicket, HoldIndex); break;
    case EButton::Revoke: bSent = Room->Revoke(); break;
    case EButton::Leave: bSent = Room->Leave(); break;
    case EButton::Forget: bSent = Room->ForgetMembership(); break;
    }
    ActionStatus = bSent ? FString() : TEXT("Not sent. Check the room binding, seat, deadline or connection state.");
    return FReply::Handled();
}

void ABeaconSampleHUD::Tick(float DeltaSeconds)
{
    Super::Tick(DeltaSeconds);
    if (!Panel) return;
    if (Room->GetPhase() != EBagleRoomPhase::Joined) bObserveSent = false;
    else if (!bObserveSent) bObserveSent = Room->Observe();
    DrawProjection();
}

bool ABeaconSampleHUD::IsCurrentProjectionValid() const
{
    const auto& View = Room->Projection();
    return View.bAvailable && bPublicValid && bPrivateValid && bChoicesValid &&
        (View.SeatId.IsEmpty() || Same(View.SeatId, TEXT("L")) || Same(View.SeatId, TEXT("R"))) &&
        Same(LastPublic, View.PublicJson) && Same(LastPrivate, View.PrivateJson) && SameChoices(LastChoices, View.Choices);
}

void ABeaconSampleHUD::DrawProjection()
{
    const auto& View = Room->Projection();
    if (!View.bAvailable)
    {
        LastPublic.Reset();
        LastPrivate.Reset();
        LastChoices.Reset();
        Intent.Reset();
        Board = FText::GetEmpty();
        bPublicValid = bPrivateValid = false;
        bChoicesValid = true;
        RenderedTicket = 0;
        PushIndex = HoldIndex = INDEX_NONE;
        return;
    }
    if (!Same(LastPublic, View.PublicJson))
    {
        LastPublic = View.PublicJson;
        bPublicValid = ReadBoard(LastPublic, Board);
    }
    if (!Same(LastPrivate, View.PrivateJson))
    {
        LastPrivate = View.PrivateJson;
        bPrivateValid = ReadPrivate(LastPrivate, Intent);
    }
    if (!SameChoices(LastChoices, View.Choices))
    {
        LastChoices = View.Choices;
        bChoicesValid = ReadChoices(LastChoices, PushIndex, HoldIndex);
    }
    RenderedTicket = IsCurrentProjectionValid() ? View.DecisionTicket : 0;
}
