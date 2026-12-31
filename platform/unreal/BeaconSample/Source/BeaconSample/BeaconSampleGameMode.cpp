#include "BeaconSampleGameMode.h"
#include "BeaconSampleHUD.h"
#include "Modules/ModuleManager.h"

ABeaconSampleGameMode::ABeaconSampleGameMode()
{
    HUDClass = ABeaconSampleHUD::StaticClass();
    DefaultPawnClass = nullptr;
    bStartPlayersAsSpectators = true;
}

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, BeaconSample, "BeaconSample");
