using UnrealBuildTool;

public class BeaconSampleTarget : TargetRules
{
    public BeaconSampleTarget(TargetInfo Target) : base(Target)
    {
        Type = TargetType.Game;
        DefaultBuildSettings = BuildSettingsVersion.V5;
        IncludeOrderVersion = EngineIncludeOrderVersion.Unreal5_5;
        ExtraModuleNames.Add("BeaconSample");
    }
}
