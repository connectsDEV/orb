using UnrealBuildTool;

public class BeaconSample : ModuleRules
{
    public BeaconSample(ReadOnlyTargetRules Target) : base(Target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
        PrivateDependencyModuleNames.AddRange(new[] { "Core", "CoreUObject", "Engine", "BagleRoom", "Json", "Slate", "SlateCore" });
    }
}
