#pragma once

#include "CoreMinimal.h"
#include "GameFramework/HUD.h"
#include "Input/Reply.h"
#include "BeaconSampleHUD.generated.h"

class UBagleRoomClient;
class SEditableTextBox;
class SWidget;

UCLASS()
class ABeaconSampleHUD final : public AHUD
{
    GENERATED_BODY()
public:
    ABeaconSampleHUD();
    void BeginPlay() override;
    void EndPlay(const EEndPlayReason::Type Reason) override;
    void Tick(float DeltaSeconds) override;
private:
    enum class EButton { Connect, JoinResume, Disconnect, Claim, Push, Hold, Revoke, Leave, Forget };
    TSharedRef<SWidget> MakeButton(const TCHAR* Label, EButton Button);
    TSharedRef<SWidget> MakeField(TSharedPtr<SEditableTextBox>& Field, const TCHAR* Hint, bool bSecret = false);
    bool Allows(EButton Button) const;
    FReply Press(EButton Button);
    void DrawProjection();

    UPROPERTY() TObjectPtr<UBagleRoomClient> Room;
    TSharedPtr<SWidget> Panel;
    TSharedPtr<SEditableTextBox> Endpoint, Credential, Project, Build, Match, Admission;
    FString ActionStatus, LastPublic, LastPrivate, Intent;
    FText Board;
    bool bObserveSent = false, bBoardValid = false;
    int64 RenderedTicket = 0;
    int32 PushIndex = INDEX_NONE, HoldIndex = INDEX_NONE;
};
