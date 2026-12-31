using UnrealBuildTool;

public class BagleRoom : ModuleRules
{
    public BagleRoom(ReadOnlyTargetRules Target) : base(Target)
    {
        PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
        PublicDependencyModuleNames.AddRange(new[] { "Core", "CoreUObject", "Engine" });
        PrivateDependencyModuleNames.Add("Json");
        PublicSystemLibraries.Add("winhttp.lib");
    }
}
