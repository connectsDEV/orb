@echo off
setlocal
cd /d "%~dp0"
set "vsroot="
for /f "usebackq tokens=*" %%i in (`"%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "vsroot=%%i"
if not defined vsroot goto :missing
call "%vsroot%\VC\Auxiliary\Build\vcvarsall.bat" x64 10.0.26100.0 -vcvars_ver=14.51.36231
if errorlevel 1 goto :missing
if not "%VCToolsVersion%"=="14.51.36231" goto :missing
if not "%WindowsSDKVersion%"=="10.0.26100.0\" goto :missing
dotnet publish src/Bagle.Cli -c Release -r win-x64 --no-restore -p:IlcUseEnvironmentalTools=true -o artifacts/native
exit /b %errorlevel%
:missing
echo Requires MSVC 14.51.36231 and Windows SDK 10.0.26100.0. 1>&2
exit /b 1
