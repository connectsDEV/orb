using UnrealBuildTool;

public class BeaconSampleEditorTarget : TargetRules
{
    public BeaconSampleEditorTarget(TargetInfo Target) : base(Target)
    {
        Type = TargetType.Editor;
        DefaultBuildSettings = BuildSettingsVersion.V5;
        IncludeOrderVersion = EngineIncludeOrderVersion.Unreal5_5;
        ExtraModuleNames.Add("BeaconSample");
    }
}
