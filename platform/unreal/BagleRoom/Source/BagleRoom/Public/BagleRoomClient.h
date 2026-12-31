#pragma once

#include "CoreMinimal.h"
#include "Components/ActorComponent.h"
#include "BagleRoomClient.generated.h"

UENUM(BlueprintType)
enum class EBagleRoomPhase : uint8 { Disconnected, Connecting, Authenticated, Joined };

USTRUCT(BlueprintType)
struct BAGLEROOM_API FBagleRoomBinding
{
    GENERATED_BODY()
    UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Bagle Room") FString ProjectId;
    UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Bagle Room") FString BuildId;
    UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Bagle Room") FString RoomId;
    UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Bagle Room") FString GameId;
    UPROPERTY(EditAnywhere, BlueprintReadWrite, Category="Bagle Room") FString DefinitionVersion;
};

USTRUCT(BlueprintType)
struct BAGLEROOM_API FBagleRoomProjection
{
    GENERATED_BODY()
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") bool bAvailable = false;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString PublicJson;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString PrivateJson;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") TArray<FString> Choices;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString SeatId;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") int64 Generation = 0;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") int64 Revision = 0;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") int64 DeadlineMs = -1;
    // Pass the ticket from the projection actually rendered, not a freshly read ticket for an old choice.
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") int64 DecisionTicket = 0;
};

USTRUCT(BlueprintType)
struct BAGLEROOM_API FBagleRoomOffer
{
    GENERATED_BODY()
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString OfferId;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString SeatId;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") int64 ExpiresAtMs = 0;
};

USTRUCT(BlueprintType)
struct BAGLEROOM_API FBagleRoomReceipt
{
    GENERATED_BODY()
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString SubmissionId;
    UPROPERTY(BlueprintReadOnly, Category="Bagle Room") FString Status;
};

struct FBagleRoomSession;

UCLASS(ClassGroup=(Bagle), meta=(BlueprintSpawnableComponent))
class BAGLEROOM_API UBagleRoomClient final : public UActorComponent
{
    GENERATED_BODY()
public:
    UBagleRoomClient();
    virtual ~UBagleRoomClient() override;
    virtual void EndPlay(const EEndPlayReason::Type Reason) override;
    virtual void BeginDestroy() override;
    virtual void TickComponent(float DeltaTime, ELevelTick TickType, FActorComponentTickFunction* Tick) override;

    // Runtime arguments only. Never bake a participant credential or admission into a Blueprint asset.
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Connect(const FString& Endpoint, const FString& ParticipantCredential, const FBagleRoomBinding& Binding);
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Join(const FString& Admission);
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Resume();
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Observe();
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Snapshot();
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Claim(const FString& OfferId);
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Action(int64 DecisionTicket, int32 ChoiceIndex);
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Revoke();
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool Leave();
    UFUNCTION(BlueprintCallable, Category="Bagle Room") void Disconnect();
    UFUNCTION(BlueprintCallable, Category="Bagle Room") bool ForgetMembership();

    UFUNCTION(BlueprintPure, Category="Bagle Room") EBagleRoomPhase GetPhase() const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") bool IsBusy() const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") bool CanAct(int64 DecisionTicket) const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") FString GetMemberId() const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") FString GetStatus() const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") FBagleRoomProjection GetProjection() const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") TArray<FBagleRoomOffer> GetOffers() const;
    UFUNCTION(BlueprintPure, Category="Bagle Room") TArray<FBagleRoomReceipt> GetReceipts() const;

    const FBagleRoomProjection& Projection() const;
    const TArray<FBagleRoomOffer>& Offers() const;
    const TArray<FBagleRoomReceipt>& Receipts() const;
private:
    TUniquePtr<FBagleRoomSession> Session;
};
