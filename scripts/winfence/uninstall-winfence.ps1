#Requires -Version 5.1
<#
.SYNOPSIS
  Tear down the Windows worker fence using the provision plan in reverse.

.DESCRIPTION
  Default is preview: without -Apply nothing changes.
  Refuses when the live machine state differs from the manifest (ACL SDDL drift,
  missing/extra slot SID, unexpected account).
  Reverses every provision step kind from plan-steps.json in reverse order.

.PARAMETER Apply
  Perform the uninstall. Requires an elevated administrator console.

.PARAMETER Throwaway
  Tear down the throwaway plan (test accounts + temp root).

.PARAMETER TimonHome
  Timon home directory that holds winfence\manifest.json.

.PARAMETER PlanPath
  Path to plan-steps.json.
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Throwaway,
  [string]$TimonHome = $(if ($env:TIMON_HOME) { $env:TIMON_HOME } else { Join-Path $env:USERPROFILE '.timon' }),
  [string]$PlanPath = '',
  # Keep the deny on the data drives even when the group empties (real slots follow; icacls on a full drive takes hours).
  [switch]$KeepDriveDeny
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $ScriptDir 'winfence-rights.ps1')
if (-not $PlanPath) { $PlanPath = Join-Path $ScriptDir 'plan-steps.json' }

$ThrowawayRootMarker = '__THROWAWAY_ROOT__'
$TimonHomeMarker = '__TIMON_HOME__'

function Get-ThrowawayRoot {
  # Same place as provision-winfence.ps1: not under the operator's profile.
  return 'C:\TimonFenceThrowaway'
}

function Expand-PlanPath([string]$Path, [string]$ThrowawayRoot) {
  if ([string]::IsNullOrEmpty($Path)) { return $Path }
  $expanded = $Path.Replace($ThrowawayRootMarker, $ThrowawayRoot).Replace($TimonHomeMarker, $TimonHome)
  # The workers root is the one the manifest's slots lie in (P16d-11): what was provisioned is what goes.
  return (Expand-FenceWorkerRoot $expanded $script:ResolvedWorkerRoot)
}

function Test-IsAdministrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-PathSddl {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  try { return (Get-Acl -LiteralPath $Path).Sddl } catch { return '' }
}

function Read-PlanBundle {
  if (-not (Test-Path -LiteralPath $PlanPath)) {
    throw "plan-steps.json not found at $PlanPath"
  }
  $doc = (Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8) | ConvertFrom-Json
  if ($Throwaway) { return $doc.throwaway } else { return $doc.default }
}

function Assert-ManifestMatchesLive {
  param($Manifest)
  foreach ($slot in $Manifest.slots) {
    $user = Get-LocalUser -Name $slot.account -ErrorAction SilentlyContinue
    if (-not $user) {
      # A run that stopped half way marked the manifest removed first: the rest may continue.
      if ($Manifest.PSObject.Properties['status'] -and $Manifest.status -eq 'removed') { continue }
      throw "uninstall refused: manifest account $($slot.account) is missing on the machine"
    }
    if ($slot.sid -and $user.SID.Value -ne $slot.sid) {
      throw "uninstall refused: live SID for $($slot.account) differs from the manifest"
    }
  }
  foreach ($acl in @($Manifest.acls)) {
    if (-not $acl.path) { continue }
    if (-not (Test-Path -LiteralPath $acl.path)) { continue }
    $live = Get-PathSddl -Path $acl.path
    if ($acl.sddlAfter -and $live -and ($live -ne $acl.sddlAfter)) {
      throw "uninstall refused: live SDDL for $($acl.path) differs from the manifest sddlAfter"
    }
  }
}

# Reverse action table: every provision kind has an uninstall counterpart (order = reverse of provision).
$ReverseKindOrder = @(
  'write-manifest',
  'cli-login',
  'rotate-password',
  'register-task',
  'set-acl',
  'create-folder',
  'show-one-time-password',
  'configure-account',
  'create-account',
  'create-group'
)

function Invoke-ReverseStep {
  param($Step, $Manifest, [string]$ThrowawayRoot)

  switch ($Step.kind) {
    'write-manifest' {
      $manifestPath = Join-Path $TimonHome 'winfence\manifest.json'
      if (Test-Path -LiteralPath $manifestPath) {
        $raw = (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
        $raw | Add-Member -NotePropertyName removedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString('o')) -Force
        $raw | Add-Member -NotePropertyName status -NotePropertyValue 'removed' -Force
        [System.IO.File]::WriteAllText($manifestPath, ($raw | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
        Write-Host "Marked manifest removed: $manifestPath"
      }
    }
    'cli-login' {
      Write-Host "cli-login reverse for $($Step.account): no automated undo (credentials stay until the profile is deleted)."
    }
    'rotate-password' {
      Write-Host "rotate-password reverse for $($Step.account): skipped (account removal clears the secret)."
    }
    'register-task' {
      $taskName = if ($Manifest) {
        ($Manifest.slots | Where-Object { $_.id -eq $Step.slot } | Select-Object -First 1).task.name
      } else { $null }
      if (-not $taskName) { $taskName = "TimonWinfence-$($Step.slot)" }
      $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
      # Throwaway and real slots share task names: only remove the task this plan's account owns.
      $owner = if ($task) { [string]$task.Principal.UserId } else { '' }
      if ($task -and ($owner -split '\\')[-1] -ne [string]$Step.account) {
        Write-Host "Kept scheduled task $taskName (runs as $owner, not $($Step.account))"
      } elseif ($task) {
        Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        Write-Host "Removed scheduled task $taskName"
      }
    }
    'set-acl' {
      $path = Expand-PlanPath ([string]$Step.path) $ThrowawayRoot
      $record = $null
      if ($Manifest) {
        $record = @($Manifest.acls) | Where-Object { $_.path -eq $path } | Select-Object -First 1
      }
      if ($record -and $record.sddlBefore -and (Test-Path -LiteralPath $path)) {
        # The DACL only: the owner was never changed, and a drive root's owner cannot be set again by Set-Acl.
        Restore-FenceDacl -Path $path -Sddl ([string]$record.sddlBefore)
        Write-Host "Restored SDDL for $path"
      } else {
        Write-Host "set-acl reverse for ${path}: no sddlBefore in manifest (skipped)"
      }
    }
    'create-folder' {
      $path = Expand-PlanPath ([string]$Step.path) $ThrowawayRoot
      if (Test-Path -LiteralPath $path) {
        # Remove only empty leaves first; root wiped after children in reverse order.
        Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "Removed folder $path"
      }
    }
    'show-one-time-password' {
      Write-Host "show-one-time-password reverse for $($Step.account): nothing to undo."
    }
    'configure-account' {
      Write-Host "configure-account reverse for $($Step.account): membership cleared when the account is removed."
    }
    'create-account' {
      $account = [string]$Step.account
      $sid = $null
      if ($Manifest) {
        $hit = @($Manifest.slots) | Where-Object { $_.account -eq $account } | Select-Object -First 1
        if ($hit) { $sid = $hit.sid }
      }
      $user = Get-LocalUser -Name $account -ErrorAction SilentlyContinue
      if ($user) {
        Remove-LocalUser -Name $account
        Write-Host "Removed local user $account"
      }
      if ($sid) {
        Get-CimInstance -ClassName Win32_UserProfile -Filter "SID='$sid'" -ErrorAction SilentlyContinue |
          ForEach-Object {
            # A CimInstance has no Delete(); Remove-CimInstance deletes the profile folder and hive.
            # Windows keeps a batch logon's hive loaded for a while: then the profile goes after a restart.
            try {
              $_ | Remove-CimInstance -ErrorAction Stop
              Write-Host "Removed profile for SID $sid"
            } catch {
              Write-Warning "Profile $($_.TargetObject.LocalPath) for SID $sid is still loaded - restart, then: Get-CimInstance Win32_UserProfile -Filter `"SID='$sid'`" | Remove-CimInstance"
            }
          }
      }
    }
    'create-group' {
      $name = [string]$Step.name
      if (Get-LocalGroup -Name $name -ErrorAction SilentlyContinue) {
        # The batch logon right names the group's SID: drop it before the group goes.
        Set-BatchLogonRight -Sid (Get-LocalGroup -Name $name).SID.Value -Remove
        Remove-LocalGroup -Name $name
        Write-Host "Removed local group $name"
      }
    }
    default {
      throw "uninstall has no reverse for provision kind: $($Step.kind)"
    }
  }
}

# --- main ---
$bundle = Read-PlanBundle
$throwawayRoot = Get-ThrowawayRoot
$manifestPath = Join-Path $TimonHome 'winfence\manifest.json'
$manifest = $null
if (Test-Path -LiteralPath $manifestPath) {
  $manifest = (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
}

# Where the slots of this setup lie: the folder above the manifest's slot roots. Without a manifest only
# the preview runs, on the root a provisioning of today would take.
$script:ResolvedWorkerRoot = if ($Throwaway) { $throwawayRoot }
  elseif ($manifest -and @($manifest.slots).Count -gt 0) { Format-FenceRoot (Split-Path -Parent ([string]@($manifest.slots)[0].root)) }
  else { Resolve-FenceWorkerRoot -WorkerRoot '' }

$reverseSteps = @($bundle.steps)
[array]::Reverse($reverseSteps)

Write-Host "Windows fence uninstall ($(if ($Throwaway) { 'throwaway' } else { 'default' }))"
Write-Host "Mode: $(if ($Apply) { 'APPLY' } else { 'PREVIEW (pass -Apply to change the machine)' })"
Write-Host "Manifest: $manifestPath"
Write-Host "Reverse kinds covered: $($ReverseKindOrder -join ', ')"
Write-Host ''
Write-Host 'Reverse steps (provision order reversed):'
$i = 0
foreach ($step in $reverseSteps) {
  $i++
  Write-Host ("  {0,2}. undo [{1}] {2}" -f $i, $step.id, $step.kind)
}

# Sanity: every provision kind appears in the reverse table.
$planKinds = @($bundle.steps | ForEach-Object { $_.kind } | Select-Object -Unique)
foreach ($kind in $planKinds) {
  if ($ReverseKindOrder -notcontains $kind) {
    throw "uninstall reverse table is missing provision kind: $kind"
  }
}

if (-not $Apply) {
  Write-Host 'Preview only: no tasks, ACLs, folders, accounts or groups were changed.'
  exit 0
}

if (-not (Test-IsAdministrator)) {
  throw 'uninstall -Apply requires an elevated administrator console'
}
if (-not $manifest) {
  throw "uninstall refused: manifest missing at $manifestPath"
}

Assert-ManifestMatchesLive -Manifest $manifest

Write-Host 'Set host.isolation.windows.enabled to false in Timon config, then drain jobs before continuing if any are live.'

foreach ($step in $reverseSteps) {
  Invoke-ReverseStep -Step $step -Manifest $manifest -ThrowawayRoot $throwawayRoot
}

# The drive deny stays while any worker account (test or real) is left in the group.
if (Get-LocalGroup -Name $FenceDenyGroup -ErrorAction SilentlyContinue) {
  $left = @(Get-LocalGroupMember -Group $FenceDenyGroup -ErrorAction SilentlyContinue | Where-Object { $_.ObjectClass -eq 'Benutzer' -or $_.ObjectClass -eq 'User' })
  if ($left.Count -eq 0 -and $KeepDriveDeny) {
    Write-Host "$FenceDenyGroup is empty; -KeepDriveDeny: the group and the drive deny stay"
  } elseif ($left.Count -eq 0) {
    Set-FenceDriveDeny -Remove -WorkerRoots @($script:ResolvedWorkerRoot)
    Remove-LocalGroup -Name $FenceDenyGroup
    Write-Host "Removed local group $FenceDenyGroup"
  } else {
    Write-Host "$FenceDenyGroup still has $($left.Count) member(s): the drive deny stays"
  }
}

# The broker policies and state, and the launcher the provision installed (tasks are gone by now).
$brokerRoot = if ($Throwaway) { Join-Path $throwawayRoot '_broker' } else { 'C:\ProgramData\Timon\winfence' }
if (Test-Path -LiteralPath $brokerRoot) {
  Remove-Item -LiteralPath $brokerRoot -Recurse -Force
  Write-Host "Removed broker folder $brokerRoot"
}
if ($Throwaway -and (Test-Path -LiteralPath $throwawayRoot)) {
  Remove-Item -LiteralPath $throwawayRoot -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "Removed throwaway root $throwawayRoot"
}
$launcher = if ($manifest -and $manifest.launcher) { [string]$manifest.launcher.path } else { '' }
# Throwaway and real slots share the launcher: keep it while another slot task still starts it.
$users = @(Get-ScheduledTask -TaskName 'TimonWinfence-*' -ErrorAction SilentlyContinue |
  Where-Object { @($_.Actions | Where-Object { "$($_.Execute)".Trim('"') -eq $launcher }).Count -gt 0 })
if ($launcher -and $users.Count -gt 0) {
  Write-Host "Kept launcher $launcher (still used by $(($users | ForEach-Object { $_.TaskName }) -join ', '))"
} elseif ($launcher -and (Test-Path -LiteralPath $launcher)) {
  Remove-Item -LiteralPath $launcher -Force
  Write-Host "Removed launcher $launcher"
}

Write-Host 'Uninstall apply finished.'
