#Requires -Version 5.1
<#
.SYNOPSIS
  Rotate Windows fence slot passwords and re-register both scheduled tasks.

.DESCRIPTION
  Default is preview: without -Apply nothing changes.
  New passwords are never written through Write-* cmdlets, Start-Transcript, or a file.
  On apply failure for a slot, that slot is left marked failed (task_logon_failed).

.PARAMETER Apply
  Perform the rotation. Requires an elevated administrator console.

.PARAMETER Throwaway
  Operate on throwaway accounts (timon-test-w1 / timon-test-w2).

.PARAMETER TimonHome
  Timon home directory that holds winfence\manifest.json.
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Throwaway,
  [string]$TimonHome = $(if ($env:TIMON_HOME) { $env:TIMON_HOME } else { Join-Path $env:USERPROFILE '.timon' })
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function New-FencePassword {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes)
}

function Test-IsAdministrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$manifestPath = Join-Path $TimonHome 'winfence\manifest.json'
$accounts = if ($Throwaway) {
  @([pscustomobject]@{ slot = 'w1'; account = 'timon-test-w1'; task = 'TimonWinfence-w1' },
    [pscustomobject]@{ slot = 'w2'; account = 'timon-test-w2'; task = 'TimonWinfence-w2' })
} else {
  @([pscustomobject]@{ slot = 'w1'; account = 'timon-w1'; task = 'TimonWinfence-w1' },
    [pscustomobject]@{ slot = 'w2'; account = 'timon-w2'; task = 'TimonWinfence-w2' })
}

if (Test-Path -LiteralPath $manifestPath) {
  $manifest = (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
  $fromManifest = @()
  foreach ($slot in $manifest.slots) {
    $fromManifest += [pscustomobject]@{
      slot    = [string]$slot.id
      account = [string]$slot.account
      task    = [string]$slot.task.name
    }
  }
  if ($fromManifest.Count -gt 0) { $accounts = $fromManifest }
}

Write-Host "Windows fence password rotation ($(if ($Throwaway) { 'throwaway' } else { 'default' }))"
Write-Host "Mode: $(if ($Apply) { 'APPLY' } else { 'PREVIEW (pass -Apply to change the machine)' })"
Write-Host "Manifest: $manifestPath"
Write-Host 'Slots:'
foreach ($a in $accounts) {
  Write-Host ("  - {0}: account={1} task={2}" -f $a.slot, $a.account, $a.task)
}
Write-Host 'Passwords are never logged (no Write-* of the secret, no transcript, no file).'

if (-not $Apply) {
  Write-Host 'Preview only: no passwords or tasks were changed.'
  exit 0
}

if (-not (Test-IsAdministrator)) {
  throw 'rotate -Apply requires an elevated administrator console'
}
if (-not (Test-Path -LiteralPath $manifestPath)) {
  throw "manifest missing at $manifestPath - run provision-winfence.ps1 first"
}

foreach ($a in $accounts) {
  $secure = ConvertTo-SecureString -String (New-FencePassword) -AsPlainText -Force
  try {
    Set-LocalUser -Name $a.account -Password $secure
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
      $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
      Set-ScheduledTask -TaskName $a.task -User $a.account -Password $plain | Out-Null
    } finally {
      if ($bstr -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
      }
    }
    Write-Host "Rotated password and re-registered task for $($a.slot) ($($a.account))."
  } catch {
    Write-Host "Slot $($a.slot) failed: task_logon_failed - $($_.Exception.Message)"
    throw
  } finally {
    $secure = $null
  }
}

Write-Host 'Password rotation finished. Run the fence probe for each slot.'
