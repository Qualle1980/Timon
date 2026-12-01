#Requires -Version 5.1
<#
.SYNOPSIS
  Copy the agent CLIs into the worker slot profiles and record their hashes (P16d-10).

.DESCRIPTION
  Default is preview: without -Apply nothing on the machine changes.

  A worker slot account reads neither the operator's profile nor a data drive,
  so it runs its own copy of every CLI, inside its own profile:

    claude  <operator>\.local\bin\claude.exe   ->  <slot profile>\.local\bin\claude.exe
    grok    <operator>\.grok\bin\grok.exe      ->  <slot profile>\.grok\bin\grok.exe
    codex   the native build of the npm package (the whole folder: bin\codex.exe,
            codex-path\rg.exe, codex-resources)
                                               ->  <slot profile>\.local\codex\
    codex-standalone  <operator>\AppData\Local\Programs\OpenAI\Codex\bin
                                               ->  <slot profile>\AppData\Local\Programs\OpenAI\Codex\bin

  The npm codex copy is the native build, never the npm launcher: the worker broker
  starts no .cmd, and the build needs no Node. The standalone install is the
  operator's OpenAI Codex app under Local\Programs (codex.exe and its siblings).
  Timon maps the operator's program onto these places itself (slotProgram,
  orchestrator/src/host/windows-fence.ts).

  A repeated run updates the copies: a file whose SHA-256 differs from its source
  is replaced, an identical one is left alone. Every file is listed with its
  hash; with -Apply the list is also written to <TimonHome>\winfence\slot-cli.json.

  No sign-in is ever copied. Each slot account signs in itself, once; the
  commands are printed at the end and never run by this script.

.PARAMETER Apply
  Copy the files. Requires an elevated administrator console. The operator runs this.

.PARAMETER TimonHome
  Timon home directory (the slots are read from <TimonHome>\winfence\manifest.json).

.PARAMETER OperatorProfile
  The profile the operator's own CLIs are installed in.

.PARAMETER CodexBuild
  The native build folder of codex (...\vendor\<target>). Found from the npm
  launcher on PATH when omitted.

.PARAMETER Only
  Limit the run to some CLIs (claude, grok, codex, codex-standalone).
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [string]$TimonHome = $(if ($env:TIMON_HOME) { $env:TIMON_HOME } else { Join-Path $env:USERPROFILE '.timon' }),
  [string]$OperatorProfile = $env:USERPROFILE,
  [string]$CodexBuild = '',
  [string[]]$Only = @('claude', 'grok', 'codex', 'codex-standalone')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-FileSha256([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

# Parse `codex --version` stdout. Kept small so tests can call it on text alone.
function Get-CodexVersionText([string]$Output) {
  if ($Output -match 'codex-cli (\d+\.\d+\.\d+)') { return $Matches[1] }
  return 'unknown'
}

# Run `<exe> --version` with a 10 s limit. Never throws: a missing or non-exe file yields unknown.
function Get-CodexExeVersion([string]$ExePath) {
  try {
    if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { return 'unknown' }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $ExePath
    $psi.Arguments = '--version'
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    if (-not $p.WaitForExit(10000)) {
      try { $p.Kill() } catch { }
      try { [void]$p.WaitForExit(2000) } catch { }
      return 'unknown'
    }
    $out = $p.StandardOutput.ReadToEnd()
    return (Get-CodexVersionText $out)
  } catch {
    return 'unknown'
  }
}

# The native build behind the npm launcher of codex: <prefix>\node_modules\@openai\codex\node_modules\@openai\codex-<platform>\vendor\<target>.
function Find-CodexBuild {
  # Every `codex` on PATH, not only the first: the standalone install (Local\Programs) usually
  # comes first and has no npm package beside it, which must not hide the npm launcher after it.
  $launchers = @(Get-Command -Name 'codex' -All -CommandType Application, ExternalScript -ErrorAction SilentlyContinue)
  foreach ($launcher in $launchers) {
    $prefix = Split-Path -Parent $launcher.Source
    $package = Join-Path $prefix 'node_modules\@openai\codex\node_modules\@openai'
    if (-not (Test-Path -LiteralPath $package -PathType Container)) { continue }
    foreach ($platform in @(Get-ChildItem -LiteralPath $package -Directory | Where-Object { $_.Name -like 'codex-win32-*' })) {
      $vendor = Join-Path $platform.FullName 'vendor'
      if (-not (Test-Path -LiteralPath $vendor -PathType Container)) { continue }
      foreach ($target in @(Get-ChildItem -LiteralPath $vendor -Directory)) {
        if (Test-Path -LiteralPath (Join-Path $target.FullName 'bin\codex.exe') -PathType Leaf) { return $target.FullName }
      }
    }
  }
  return $null
}

# One CLI: where the operator has it, where a slot gets it (relative to the slot's profile), and how the slot signs in.
function Get-SlotCliSpecs {
  $specs = @()
  $specs += [pscustomobject]@{
    Name = 'claude'; Kind = 'file'
    Source = (Join-Path $OperatorProfile '.local\bin\claude.exe'); Target = '.local\bin\claude.exe'
    Program = '.local\bin\claude.exe'; Login = 'auth login'
  }
  $specs += [pscustomobject]@{
    Name = 'grok'; Kind = 'file'
    Source = (Join-Path $OperatorProfile '.grok\bin\grok.exe'); Target = '.grok\bin\grok.exe'
    Program = '.grok\bin\grok.exe'; Login = 'login --device-auth'
  }
  $build = $CodexBuild
  if (-not $build) { $build = Find-CodexBuild }
  $specs += [pscustomobject]@{
    Name = 'codex'; Kind = 'folder'
    Source = $build; Target = '.local\codex'
    # The file store keeps the sign-in in <profile>\.codex\auth.json, where Timon links it into each mission's folder.
    Program = '.local\codex\bin\codex.exe'; Login = '-c cli_auth_credentials_store="file" login --device-auth'
  }
  # Standalone OpenAI Codex app (operator Local\Programs). Only when codex.exe is there.
  $standaloneBin = Join-Path $OperatorProfile 'AppData\Local\Programs\OpenAI\Codex\bin'
  $standaloneSource = $null
  if (Test-Path -LiteralPath (Join-Path $standaloneBin 'codex.exe') -PathType Leaf) {
    $standaloneSource = $standaloneBin
  }
  $specs += [pscustomobject]@{
    Name = 'codex-standalone'; Kind = 'folder'
    Source = $standaloneSource; Target = 'AppData\Local\Programs\OpenAI\Codex\bin'
    Program = 'AppData\Local\Programs\OpenAI\Codex\bin\codex.exe'
    Login = '-c cli_auth_credentials_store="file" login --device-auth'
  }
  return @($specs | Where-Object { $Only -contains $_.Name })
}

# Every file one CLI brings: its source and where it lands below a profile.
function Get-SlotCliFiles($Spec) {
  if (-not $Spec.Source) { return @() }
  if ($Spec.Kind -eq 'file') {
    if (-not (Test-Path -LiteralPath $Spec.Source -PathType Leaf)) { return @() }
    return @([pscustomobject]@{ Source = $Spec.Source; Relative = $Spec.Target })
  }
  if (-not (Test-Path -LiteralPath $Spec.Source -PathType Container)) { return @() }
  # GetFiles answers with the root exactly as it was passed (a short 8.3 name stays one), so the rest is the relative path.
  $root = ([string]$Spec.Source).TrimEnd('\')
  return @([System.IO.Directory]::GetFiles($root, '*', [System.IO.SearchOption]::AllDirectories) | Sort-Object | ForEach-Object {
      [pscustomobject]@{ Source = $_; Relative = (Join-Path $Spec.Target $_.Substring($root.Length + 1)) }
    })
}

function Read-Slots {
  $manifestPath = Join-Path $TimonHome 'winfence\manifest.json'
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "no manifest at $manifestPath - provision the worker fence first (provision-winfence.ps1)"
  }
  $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  return @($manifest.slots)
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

# --- main ---
$slots = Read-Slots
$specs = Get-SlotCliSpecs
Write-Host "Worker slot CLIs ($(if ($Apply) { 'APPLY' } else { 'PREVIEW (pass -Apply to copy)' }))"
Write-Host "TimonHome: $TimonHome"

if ($Apply -and -not (Test-IsAdministrator)) {
  throw 'winfence-slot-cli -Apply requires an elevated administrator console'
}

$records = New-Object System.Collections.Generic.List[object]
$missing = New-Object System.Collections.Generic.List[string]
foreach ($spec in $specs) {
  $files = @(Get-SlotCliFiles $spec)
  if ($files.Count -eq 0) {
    $where = $spec.Source
    if (-not $where) { $where = 'not found (pass -CodexBuild <...\vendor\<target>>)' }
    Write-Host "  $($spec.Name): the operator has no copy to take ($where) - skipped"
    $missing.Add($spec.Name) | Out-Null
    continue
  }
  foreach ($slot in $slots) {
    $slotProfile = [string]$slot.profile
    foreach ($file in $files) {
      $target = Join-Path $slotProfile $file.Relative
      $sourceSha = Get-FileSha256 $file.Source
      $targetSha = Get-FileSha256 $target
      $previousSha = $targetSha
      $action = if ($null -eq $targetSha) { 'copy' } elseif ($targetSha -ne $sourceSha) { 'update' } else { 'unchanged' }
      if ($Apply -and $action -ne 'unchanged') {
        $dir = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        Copy-Item -LiteralPath $file.Source -Destination $target -Force
        $targetSha = Get-FileSha256 $target
        if ($targetSha -ne $sourceSha) { throw "the copy of $($file.Source) at $target does not have its hash" }
      }
      Write-Host ("  {0,-6} {1} [{2}] {3} sha256={4}" -f $spec.Name, $slot.id, $action, $target, $sourceSha)
      $records.Add([pscustomobject]@{
          cli = $spec.Name; slot = [string]$slot.id; path = $target; source = $file.Source
          sha256 = $sourceSha; previousSha256 = $(if ($action -eq 'update') { $previousSha } else { $null })
          action = $(if ($Apply) { $action } else { "would-$action" })
        }) | Out-Null
    }
  }
}

# Version report for the npm and standalone Codex copies. Never fails the run.
# In preview the slot side is the current target file (what is already there).
foreach ($spec in $specs) {
  if ($spec.Name -ne 'codex' -and $spec.Name -ne 'codex-standalone') { continue }
  if ($missing -contains $spec.Name) { continue }
  try {
    $rel = [string]$spec.Program
    $targetRel = [string]$spec.Target
    if ($targetRel -and $rel.StartsWith($targetRel, [System.StringComparison]::OrdinalIgnoreCase)) {
      $rel = $rel.Substring($targetRel.Length).TrimStart('\')
    }
    $opExe = if ($spec.Kind -eq 'file') { [string]$spec.Source } else { Join-Path ([string]$spec.Source) $rel }
    $opVer = Get-CodexExeVersion $opExe
    foreach ($slot in $slots) {
      $slotExe = Join-Path ([string]$slot.profile) $spec.Program
      $slotVer = Get-CodexExeVersion $slotExe
      $mark = ''
      if ($opVer -ne 'unknown' -and $slotVer -ne 'unknown') {
        try {
          if ([version]$slotVer -lt [version]$opVer) { $mark = ' (behind)' }
          elseif ([version]$slotVer -eq [version]$opVer) { $mark = ' (ok)' }
        } catch { }
      }
      Write-Host ("  version {0} operator={1} {2}={3}{4}" -f $spec.Name, $opVer, $slot.id, $slotVer, $mark)
    }
  } catch {
    # Version errors must not fail the run.
  }
}

# The daemon runs as the operator, unelevated, and must see each slot's own CLI copies and
# sign-in files (it checks them before every slot launch). A profile grants only SYSTEM,
# Administrators and its account, so the operator gets read on it. The fence keeps slots
# away from the operator; the operator reading a slot weakens nothing.
$operatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($slot in $slots) {
  $slotProfile = [string]$slot.profile
  if (-not (Test-Path -LiteralPath $slotProfile -PathType Container)) { continue }
  if ($Apply) {
    & icacls.exe $slotProfile /grant "*${operatorSid}:(OI)(CI)RX" /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls could not grant the operator read on $slotProfile (exit $LASTEXITCODE)" }
    Write-Host "  operator read on $slotProfile [granted]"
  } else {
    Write-Host "  operator read on $slotProfile [would-grant]"
  }
}

if ($Apply) {
  $logPath = Join-Path $TimonHome 'winfence\slot-cli.json'
  $log = [ordered]@{
    version   = 1
    updatedAt = (Get-Date).ToUniversalTime().ToString('o')
    # ToArray: @() over a generic List inside a hashtable literal throws in PowerShell 5.1.
    files     = $records.ToArray()
  }
  Write-Utf8NoBom -Path $logPath -Text ($log | ConvertTo-Json -Depth 6)
  Write-Host "Wrote $logPath"
} else {
  Write-Host 'Preview only: no file was copied.'
}

Write-Host ''
Write-Host 'Slot sign-in (never run by this script; once per slot account, with a device code confirmed in the browser):'
foreach ($slot in $slots) {
  foreach ($spec in $specs) {
    if ($missing -contains $spec.Name) { continue }
    $program = Join-Path ([string]$slot.profile) $spec.Program
    Write-Host ("  {0} {1}: runas /user:{2} ""{3} {4}""" -f $slot.id, $spec.Name, $slot.account, $program, $spec.Login.Replace('"', '\"'))
  }
}
Write-Host 'Without the account password: start the same command through the slot broker, the way Timon starts a mission (README, "Slot sign-in").'
