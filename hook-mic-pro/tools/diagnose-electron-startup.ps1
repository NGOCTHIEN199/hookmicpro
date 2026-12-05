[CmdletBinding()]
param(
  [string]$ExecutablePath,
  [switch]$Run,
  [ValidateRange(1, 600)]
  [int]$ObserveSeconds = 30
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$expectedExecutable = Join-Path $projectRoot 'dist\win-unpacked\HOOK MIC PRO.exe'

if ([string]::IsNullOrWhiteSpace($ExecutablePath)) {
  $ExecutablePath = $expectedExecutable
}

$resolvedExecutable = (Resolve-Path -LiteralPath $ExecutablePath).Path
if (-not [string]::Equals(
    $resolvedExecutable,
    $expectedExecutable,
    [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'Only dist\win-unpacked\HOOK MIC PRO.exe is allowed by this diagnostic script.'
}

$diagnosticDirectory = Join-Path $env:LOCALAPPDATA 'HOOK MIC PRO\StartupDiagnostics'
New-Item -ItemType Directory -Path $diagnosticDirectory -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$script:diagnosticLog = Join-Path $diagnosticDirectory "startup-$stamp.log"
$standardOutputLog = Join-Path $diagnosticDirectory "startup-$stamp.stdout.log"
$standardErrorLog = Join-Path $diagnosticDirectory "startup-$stamp.stderr.log"
$startedAt = Get-Date

function Write-DiagnosticLine {
  param([Parameter(Mandatory = $true)][string]$Message)
  Add-Content -LiteralPath $script:diagnosticLog `
    -Value "[$(Get-Date -Format o)] $Message" -Encoding UTF8
}

function Get-PeMachine {
  param([Parameter(Mandatory = $true)][string]$Path)

  $stream = [System.IO.File]::OpenRead($Path)
  $reader = New-Object System.IO.BinaryReader($stream)
  try {
    if ($reader.ReadUInt16() -ne 0x5A4D) {
      return 'invalid DOS signature'
    }

    $stream.Position = 0x3C
    $peOffset = $reader.ReadInt32()
    if ($peOffset -lt 0 -or $peOffset -gt ($stream.Length - 6)) {
      return 'invalid PE header offset'
    }

    $stream.Position = $peOffset
    if ($reader.ReadUInt32() -ne 0x00004550) {
      return 'invalid PE signature'
    }

    $machine = $reader.ReadUInt16()
    switch ($machine) {
      0x8664 { return 'x64' }
      0x014C { return 'x86' }
      0xAA64 { return 'ARM64' }
      default { return ('unknown 0x{0:X4}' -f $machine) }
    }
  } finally {
    $reader.Dispose()
  }
}

Write-DiagnosticLine 'External startup diagnostic started.'
Write-DiagnosticLine "Run requested: $Run"
Write-DiagnosticLine "Executable: $resolvedExecutable"
Write-DiagnosticLine "Observed at: $($startedAt.ToString('o'))"
Write-DiagnosticLine "OS architecture: $([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture)"
Write-DiagnosticLine "Process architecture: $([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture)"

$os = Get-CimInstance -ClassName Win32_OperatingSystem
Write-DiagnosticLine "Windows: $($os.Caption); version=$($os.Version); build=$($os.BuildNumber); architecture=$($os.OSArchitecture)"

$file = Get-Item -LiteralPath $resolvedExecutable
$version = $file.VersionInfo
Write-DiagnosticLine "EXE: bytes=$($file.Length); modified=$($file.LastWriteTime.ToString('o')); fileVersion=$($version.FileVersion); productVersion=$($version.ProductVersion); company=$($version.CompanyName)"
Write-DiagnosticLine "PE architecture: $(Get-PeMachine -Path $resolvedExecutable)"
Write-DiagnosticLine "SHA256: $((Get-FileHash -LiteralPath $resolvedExecutable -Algorithm SHA256).Hash)"
$signature = Get-AuthenticodeSignature -FilePath $resolvedExecutable
Write-DiagnosticLine "Authenticode status: $($signature.Status)"

$resourcesPath = Join-Path (Split-Path -Parent $resolvedExecutable) 'resources'
$asarPath = Join-Path $resourcesPath 'app.asar'
$nativeHostPath = Join-Path $resourcesPath 'native\host.js'
Write-DiagnosticLine "Resources directory exists: $(Test-Path -LiteralPath $resourcesPath -PathType Container)"
Write-DiagnosticLine "app.asar exists: $(Test-Path -LiteralPath $asarPath -PathType Leaf)"
Write-DiagnosticLine "Native Host entry exists: $(Test-Path -LiteralPath $nativeHostPath -PathType Leaf)"
Write-DiagnosticLine "External logs: $diagnosticDirectory"

if (-not $Run) {
  Write-DiagnosticLine 'EXE was not launched. To explicitly request a controlled run, pass -Run.'
  Write-Output "Static diagnostic written to: $script:diagnosticLog"
  return
}

Write-DiagnosticLine "Launching unpacked app with Chromium logging; observation window is $ObserveSeconds seconds."
try {
  $process = Start-Process -FilePath $resolvedExecutable `
    -ArgumentList @('--enable-logging=stderr', '--v=1') `
    -RedirectStandardOutput $standardOutputLog `
    -RedirectStandardError $standardErrorLog `
    -PassThru
  Write-DiagnosticLine "Process created; pid=$($process.Id)"

  if ($process.WaitForExit($ObserveSeconds * 1000)) {
    $process.Refresh()
    Write-DiagnosticLine "Process exited; exitCode=$($process.ExitCode)"
  } else {
    Write-DiagnosticLine "Process remained active after $ObserveSeconds seconds; it was not terminated."
    Write-DiagnosticLine 'If a window is visible, close the app normally. Do not force-close it as part of this script.'
  }
} catch {
  Write-DiagnosticLine "Process launch failed: $($_.Exception.Message)"
  throw
}

foreach ($outputPath in @($standardOutputLog, $standardErrorLog)) {
  if (Test-Path -LiteralPath $outputPath -PathType Leaf) {
    Write-DiagnosticLine "Captured output file: $outputPath"
    try {
      Get-Content -LiteralPath $outputPath -Tail 200 | ForEach-Object {
        Write-DiagnosticLine "CHROMIUM: $_"
      }
    } catch {
      Write-DiagnosticLine "Could not read captured output yet: $($_.Exception.Message)"
    }
  }
}

$startupLog = Join-Path $env:APPDATA 'NGUYEN NGOC THIEN\HOOK MIC PRO\startup.log'
if (Test-Path -LiteralPath $startupLog -PathType Leaf) {
  Write-DiagnosticLine "Main Process startup log found: $startupLog"
  Get-Content -LiteralPath $startupLog -Tail 200 | ForEach-Object {
    Write-DiagnosticLine "MAIN: $_"
  }
} else {
  Write-DiagnosticLine "Main Process startup log not found at expected path: $startupLog"
}

Write-Output "Startup diagnostic written to: $script:diagnosticLog"
