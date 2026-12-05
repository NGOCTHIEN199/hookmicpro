#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$WorkRoot = (Join-Path $PSScriptRoot "work"),
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Release",
    [switch]$Build
)

$ErrorActionPreference = "Stop"
$repoUrl = "https://github.com/microsoft/Windows-driver-samples.git"
$checkout = Join-Path $WorkRoot "Windows-driver-samples"
$solution = Join-Path $checkout "audio\sysvad\sysvad.sln"

function Require-Command([string]$Name) {
    $command = Get-Command $Name -ErrorAction SilentlyContinue
    if (-not $command) {
        throw "Required command '$Name' was not found. Install Git and Visual Studio with the Windows SDK/WDK build tools, then open an x64 Native Tools PowerShell prompt."
    }
    return $command.Source
}

$git = Require-Command "git"
New-Item -ItemType Directory -Force -Path $WorkRoot | Out-Null

if (-not (Test-Path (Join-Path $checkout ".git"))) {
    & $git clone --depth 1 --filter=blob:none --sparse $repoUrl $checkout
    if ($LASTEXITCODE -ne 0) { throw "Could not clone the official Microsoft Windows Driver Samples repository." }
}

Push-Location $checkout
try {
    & $git sparse-checkout set audio/sysvad wil
    if ($LASTEXITCODE -ne 0) { throw "Could not enable sparse checkout for SysVAD and WIL." }

    & $git submodule update --init --depth 1 -- wil
    if ($LASTEXITCODE -ne 0) { throw "Could not initialize the WIL submodule required by SysVAD." }
}
finally {
    Pop-Location
}

if (-not (Test-Path $solution)) {
    throw "The official SysVAD solution was not found at '$solution'."
}

Write-Host "Official Microsoft SysVAD sample prepared at: $checkout"
Write-Host "This is an upstream reference sample, not the HOOK MIC PRO driver."
Write-Host "The upstream sample's documented virtual endpoints simulate audio (including tone generation); this script does not connect the HOOK MIC PRO PCM stream."
Write-Host "No driver is installed, no test-signing setting is changed, and no security feature is disabled."

if (-not $Build) {
    Write-Host "Preparation only. Re-run with -Build from a machine with the matching Visual Studio, Windows SDK, and WDK installed."
    exit 0
}

$msbuild = Get-Command "msbuild.exe" -ErrorAction SilentlyContinue
if (-not $msbuild) {
    throw "msbuild.exe was not found. Install Visual Studio C++ build tools and the Windows Driver Kit, then use the x64 Native Tools PowerShell prompt."
}

$buildLog = Join-Path $WorkRoot "sysvad-build.log"
Write-Host "Building upstream SysVAD solution: $Configuration|x64"
& $msbuild.Source $solution /m /v:minimal "/p:Configuration=$Configuration" "/p:Platform=x64" "/flp:logfile=$buildLog;verbosity=normal"
$buildExit = $LASTEXITCODE
if ($buildExit -ne 0) {
    throw "Upstream SysVAD build failed with exit code $buildExit. See $buildLog. This does not indicate a HOOK MIC PRO driver build."
}

Write-Host "Upstream SysVAD build succeeded. Log: $buildLog"
Write-Host "This result only validates the sample toolchain; it does not create or validate the HOOK MIC PRO endpoint or PCM bridge."