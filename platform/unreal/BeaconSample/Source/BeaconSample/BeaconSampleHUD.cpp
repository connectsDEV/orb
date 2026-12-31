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
                    + SVerticalBox::Slot().AutoHeight().Padding(3)[SNew(STextBlock).Text_Lambda([this] { return Board; })]
                    + SVerticalBox::Slot().AutoHeight().Padding(3)
                    [SNew(STextBlock).Text_Lambda([this]
                    {
                        const auto& View = Room->Projection();
                        if (!View.bAvailable) return FText::GetEmpty();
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
    case EButton::Claim: return Room->Projection().SeatId.IsEmpty() && !Room->Offers().IsEmpty();
    case EButton::Push: return PushIndex != INDEX_NONE && Room->CanAct(RenderedTicket);
    case EButton::Hold: return HoldIndex != INDEX_NONE && Room->CanAct(RenderedTicket);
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

void ABeaconSampleHUD::DrawProjection()
{
    const auto& View = Room->Projection();
    if (!View.bAvailable)
    {
        bBoardValid = false;
        LastPublic.Reset();
        Board = FText::FromString(TEXT("Board unavailable"));
    }
    else if (!LastPublic.Equals(View.PublicJson, ESearchCase::CaseSensitive))
    {
        LastPublic = View.PublicJson;
        TSharedPtr<FJsonObject> Public;
        double Cell, Turn, ResolvedTurn;
        FString Left, Right, Winner;
        bBoardValid = FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(LastPublic), Public) && Public.IsValid() &&
            Public->Values.Num() == 6 && Public->TryGetNumberField(TEXT("position"), Cell) && Cell >= 0 && Cell <= 8 && Cell == int32(Cell) &&
            Public->TryGetNumberField(TEXT("turn"), Turn) && Turn >= 1 && Turn <= 15 && Turn == int32(Turn) &&
            Public->TryGetNumberField(TEXT("resolvedTurn"), ResolvedTurn) && ResolvedTurn >= 0 && ResolvedTurn <= Turn && ResolvedTurn == int32(ResolvedTurn) &&
            Public->TryGetStringField(TEXT("L"), Left) && Public->TryGetStringField(TEXT("R"), Right);
        if (bBoardValid)
        {
            const auto Result = Public->TryGetField(TEXT("winner"));
            if (!Result) bBoardValid = false;
            else if (Result->Type == EJson::Null) Winner = TEXT("in play");
            else if (Result->Type == EJson::String)
            {
                Winner = Result->AsString();
                bBoardValid = Winner.Equals(TEXT("L"), ESearchCase::CaseSensitive) || Winner.Equals(TEXT("R"), ESearchCase::CaseSensitive) ||
                    Winner.Equals(TEXT("tie"), ESearchCase::CaseSensitive);
            }
            else bBoardValid = false;
        }
        if (bBoardValid)
        {
            FString Lane;
            for (int32 I = 0; I < 9; ++I) Lane += I == int32(Cell) ? TEXT("[ * ] ") : TEXT("[   ] ");
            Board = FText::FromString(FString::Printf(TEXT("%s\nCell %d / turn %d / resolved %d\nL: %s    R: %s\nWinner: %s"),
                *Lane, int32(Cell), int32(Turn), int32(ResolvedTurn), *Left, *Right, *Winner));
        }
        else Board = FText::FromString(TEXT("Invalid Beacon board"));
    }
    if (!LastPrivate.Equals(View.PrivateJson, ESearchCase::CaseSensitive))
    {
        LastPrivate = View.PrivateJson;
        Intent.Reset();
        TSharedPtr<FJsonObject> Private;
        if (FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(LastPrivate), Private) && Private)
        {
            const TSharedPtr<FJsonObject>* OwnIntent = nullptr;
            FString Choice;
            if (Private->TryGetObjectField(TEXT("intent"), OwnIntent) && OwnIntent && OwnIntent->IsValid() &&
                (*OwnIntent)->TryGetStringField(TEXT("choice"), Choice) &&
                (Choice.Equals(TEXT("push"), ESearchCase::CaseSensitive) || Choice.Equals(TEXT("hold"), ESearchCase::CaseSensitive)))
                Intent = TEXT("   Your recorded intent: ") + Choice;
        }
    }
    RenderedTicket = bBoardValid ? View.DecisionTicket : 0;
    PushIndex = HoldIndex = INDEX_NONE;
    if (RenderedTicket)
        for (int32 I = 0; I < View.Choices.Num(); ++I)
        {
            if (View.Choices[I].Equals(TEXT("\"push\""), ESearchCase::CaseSensitive)) PushIndex = I;
            if (View.Choices[I].Equals(TEXT("\"hold\""), ESearchCase::CaseSensitive)) HoldIndex = I;
        }
}
