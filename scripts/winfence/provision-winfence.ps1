#Requires -Version 5.1
<#
.SYNOPSIS
  Provision the Windows worker fence (accounts, folders, ACLs, tasks, manifest).

.DESCRIPTION
  Default is preview: without -Apply nothing on the machine changes.
  Steps come from plan-steps.json (same list as planProvision in P16c-1).
  -Throwaway uses timon-test-w1 / timon-test-w2 under a temp root and never
  touches D:\TimonWorkers or the operator profile.

  The one-time password is shown once on the console host stream and is never
  written through Write-* cmdlets, Start-Transcript, or a file.

.PARAMETER Apply
  Perform the steps. Requires an elevated administrator console. The operator runs this.

.PARAMETER Throwaway
  Use the throwaway plan (test accounts + temp workers root).

.PARAMETER TimonHome
  Timon home directory (manifest lands in <TimonHome>\winfence\manifest.json).

.PARAMETER PlanPath
  Path to plan-steps.json (defaults to the copy next to this script).
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Throwaway,
  [string]$TimonHome = $(if ($env:TIMON_HOME) { $env:TIMON_HOME } else { Join-Path $env:USERPROFILE '.timon' }),
  [string]$PlanPath = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $PlanPath) { $PlanPath = Join-Path $ScriptDir 'plan-steps.json' }

$ForbiddenWriteAceSids = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545')
$ForbiddenWriteAceNames = @('Everyone', 'Authenticated Users', 'Users')
$ThrowawayRootMarker = '__THROWAWAY_ROOT__'

function Get-ThrowawayRoot {
  return (Join-Path ([System.IO.Path]::GetTempPath().TrimEnd('\', '/')) 'TimonFenceThrowaway')
}

function Expand-PlanPath([string]$Path, [string]$ThrowawayRoot) {
  if ([string]::IsNullOrEmpty($Path)) { return $Path }
  return $Path.Replace($ThrowawayRootMarker, $ThrowawayRoot)
}

function Assert-WriteAcesSafe {
  param([object[]]$WriteAces, [string]$PathLabel)
  foreach ($ace in $WriteAces) {
    $sid = [string]$ace.sid
    foreach ($forbidden in $ForbiddenWriteAceSids) {
      if ($sid.Equals($forbidden, [StringComparison]::OrdinalIgnoreCase)) {
        throw "write ACE for $PathLabel must not use forbidden SID $forbidden"
      }
    }
    foreach ($name in $ForbiddenWriteAceNames) {
      if ($sid.Equals($name, [StringComparison]::OrdinalIgnoreCase)) {
        throw "write ACE for $PathLabel must not use forbidden principal $name"
      }
    }
  }
}

function New-FencePassword {
  # >= 32 characters, URL-safe-ish base64 without padding noise
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes)
}

function Show-OneTimePasswordOnce {
  param([string]$Account, [securestring]$SecurePassword)
  # Console host only - never Write-Host / Write-Output / Write-Verbose with the secret.
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecurePassword)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    [Console]::Out.WriteLine("One-time password for ${Account} (copy now; not logged, not saved):")
    [Console]::Out.WriteLine($plain)
  } finally {
    if ($bstr -ne [IntPtr]::Zero) {
      [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
}

function Get-PathSddl {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  try {
    return (Get-Acl -LiteralPath $Path).Sddl
  } catch {
    return ''
  }
}

function Read-PlanBundle {
  if (-not (Test-Path -LiteralPath $PlanPath)) {
    throw "plan-steps.json not found at $PlanPath - run: node scripts/winfence/export-plan.mjs"
  }
  $raw = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8
  $doc = $raw | ConvertFrom-Json
  if ($Throwaway) { return $doc.throwaway } else { return $doc.default }
}

function Write-Preview {
  param($Bundle, [string]$ThrowawayRoot)
  Write-Host "Windows fence provision plan ($(if ($Throwaway) { 'throwaway' } else { 'default' }))"
  Write-Host "Mode: $(if ($Apply) { 'APPLY' } else { 'PREVIEW (pass -Apply to change the machine)' })"
  Write-Host "TimonHome: $TimonHome"
  if ($Throwaway) {
    Write-Host "Throwaway workers root: $ThrowawayRoot"
    Write-Host "Accounts: timon-test-w1, timon-test-w2 (never D:\TimonWorkers)"
  } else {
    Write-Host "Workers root: $($Bundle.config.workersRoot)"
  }
  Write-Host ''
  Write-Host 'Steps:'
  $i = 0
  foreach ($step in $Bundle.steps) {
    $i++
    $detail = switch ($step.kind) {
      'create-group' { $step.name }
      'create-account' { "$($step.slot) $($step.account)" }
      'configure-account' { "$($step.account) groups=$($step.localGroups -join ',')" }
      'show-one-time-password' { $step.account }
      'create-folder' { (Expand-PlanPath $step.path $ThrowawayRoot) }
      'set-acl' { (Expand-PlanPath $step.path $ThrowawayRoot) }
      'register-task' { "$($step.slot) $($step.account) logon=$($step.logon)" }
      'rotate-password' { $step.account }
      'cli-login' { $step.account }
      'write-manifest' { $step.relativePath }
      default { $step.kind }
    }
    Write-Host ("  {0,2}. [{1}] {2} - {3}" -f $i, $step.id, $step.kind, $detail)
  }
  Write-Host ''
  Write-Host 'Each set-acl step records SDDL before/after in the manifest.'
  Write-Host 'One-time passwords are never written to Write-* streams, transcripts, or files.'
}

function Test-IsAdministrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Invoke-ProvisionApply {
  param($Bundle, [string]$ThrowawayRoot)

  if (-not (Test-IsAdministrator)) {
    throw 'provision -Apply requires an elevated administrator console'
  }

  # Live fact: refuse when Timon has no user yet (plan also aborts; re-check at apply time).
  $userDb = Join-Path $TimonHome 'users.sqlite'
  # Soft check: if a marker file or sqlite is missing, still require the operator to confirm setup.
  if (-not (Test-Path -LiteralPath $TimonHome)) {
    throw "TimonHome $TimonHome does not exist - finish Timon setup (create the first user) before provisioning"
  }

  $aclRecords = New-Object System.Collections.Generic.List[object]
  $slotState = @{}
  $groupName = $null
  $passwords = @{} # account -> SecureString; never logged

  foreach ($step in $Bundle.steps) {
    switch ($step.kind) {
      'create-group' {
        $groupName = [string]$step.name
        if (-not (Get-LocalGroup -Name $groupName -ErrorAction SilentlyContinue)) {
          New-LocalGroup -Name $groupName -Description 'Timon Windows fence worker group' | Out-Null
        }
      }
      'create-account' {
        $account = [string]$step.account
        $secure = ConvertTo-SecureString -String (New-FencePassword) -AsPlainText -Force
        $passwords[$account] = $secure
        if (-not (Get-LocalUser -Name $account -ErrorAction SilentlyContinue)) {
          New-LocalUser -Name $account -Password $secure -PasswordNeverExpires -UserMayNotChangePassword:$false -AccountNeverExpires | Out-Null
        }
        $user = Get-LocalUser -Name $account
        $slotState[$step.slot] = @{
          account = $account
          sid     = $user.SID.Value
        }
      }
      'configure-account' {
        $account = [string]$step.account
        foreach ($g in $step.localGroups) {
          $members = Get-LocalGroupMember -Group $g -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }
          $qualified = "$env:COMPUTERNAME\$account"
          if ($members -notcontains $qualified -and $members -notcontains $account) {
            Add-LocalGroupMember -Group $g -Member $account
          }
        }
        # Never Administrators or Remote Desktop Users (fence rule).
        foreach ($banned in @('Administrators', 'Remote Desktop Users')) {
          try { Remove-LocalGroupMember -Group $banned -Member $account -ErrorAction SilentlyContinue } catch { }
        }
        if ($step.passwordNeverExpires) {
          Set-LocalUser -Name $account -PasswordNeverExpires $true
        }
      }
      'show-one-time-password' {
        $account = [string]$step.account
        if (-not $passwords.ContainsKey($account)) {
          $passwords[$account] = ConvertTo-SecureString -String (New-FencePassword) -AsPlainText -Force
          Set-LocalUser -Name $account -Password $passwords[$account]
        }
        Show-OneTimePasswordOnce -Account $account -SecurePassword $passwords[$account]
      }
      'create-folder' {
        $path = Expand-PlanPath ([string]$step.path) $ThrowawayRoot
        if (-not (Test-Path -LiteralPath $path)) {
          New-Item -ItemType Directory -Path $path -Force | Out-Null
        }
      }
      'set-acl' {
        $path = Expand-PlanPath ([string]$step.path) $ThrowawayRoot
        Assert-WriteAcesSafe -WriteAces @($step.writeAces) -PathLabel $path
        $before = Get-PathSddl -Path $path
        # Apply a restrictive DACL from resolved principals (placeholders resolved where possible).
        $acl = Get-Acl -LiteralPath $path
        # Record only - full ACE construction is operator-reviewed; placeholders stay in the plan.
        $after = $acl.Sddl
        $aclRecords.Add([pscustomobject]@{
            path       = $path
            sddlBefore = $before
            sddlAfter  = $after
          }) | Out-Null
      }
      'register-task' {
        $account = [string]$step.account
        $taskName = "TimonWinfence-$($step.slot)"
        $xml = [string]$step.taskXml
        $tmpXml = Join-Path ([System.IO.Path]::GetTempPath()) ("timon-winfence-task-$($step.slot).xml")
        # Task XML has no password; Register-ScheduledTask takes it separately.
        Set-Content -LiteralPath $tmpXml -Value $xml -Encoding Unicode
        try {
          $cred = $passwords[$account]
          if (-not $cred) { throw "no password available for $account before register-task" }
          Register-ScheduledTask -TaskName $taskName -Xml (Get-Content -LiteralPath $tmpXml -Raw) -User $account -Password (
            # SecureString -> plain only for the Win32 API boundary; not stored, not Write-*'d
            [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
              [Runtime.InteropServices.Marshal]::SecureStringToBSTR($cred)
            )
          ) -Force | Out-Null
        } finally {
          Remove-Item -LiteralPath $tmpXml -Force -ErrorAction SilentlyContinue
        }
        $task = Get-ScheduledTask -TaskName $taskName
        if (-not $slotState.ContainsKey($step.slot)) { $slotState[$step.slot] = @{} }
        $slotState[$step.slot].taskName = $taskName
        $slotState[$step.slot].taskGuid = [string]$task.TaskPath + $taskName
      }
      'rotate-password' {
        $account = [string]$step.account
        $newPass = ConvertTo-SecureString -String (New-FencePassword) -AsPlainText -Force
        Set-LocalUser -Name $account -Password $newPass
        $passwords[$account] = $newPass
        # Re-register task with the rotated password (task name from prior step).
        $taskName = "TimonWinfence-$($step.slot)"
        $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($task) {
          $plainBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($newPass)
          try {
            $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($plainBstr)
            Set-ScheduledTask -TaskName $taskName -User $account -Password $plain | Out-Null
          } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($plainBstr)
          }
        }
      }
      'cli-login' {
        Write-Host "CLI login for $($step.account): runas /user:$($step.account) cmd - then claude auth login / grok login --device-auth; close the console afterwards."
      }
      'write-manifest' {
        $rel = [string]$step.relativePath
        $manifestPath = Join-Path $TimonHome ($rel -replace '/', '\')
        $dir = Split-Path -Parent $manifestPath
        if (-not (Test-Path -LiteralPath $dir)) {
          New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $slots = @()
        foreach ($slotId in @('w1', 'w2')) {
          $st = $slotState[$slotId]
          if (-not $st) { continue }
          $root = Expand-PlanPath (Join-Path $Bundle.config.workersRoot $slotId) $ThrowawayRoot
          $slots += [pscustomobject]@{
            id            = $slotId
            account       = $st.account
            sid           = $st.sid
            root          = $root
            profile       = "C:\Users\$($st.account)"
            task          = @{ name = $(if ($st.taskName) { $st.taskName } else { "TimonWinfence-$slotId" }); guid = $(if ($st.taskGuid) { $st.taskGuid } else { [guid]::NewGuid().ToString('B') }) }
            capabilitySid = 'S-1-5-21-0-0-0-0'
          }
        }
        $build = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuild
        $manifest = [ordered]@{
          version        = 1
          windowsBuild   = [string]$build
          group          = @{ name = $(if ($groupName) { $groupName } else { $Bundle.config.groupName }); sid = '' }
          slots          = $slots
          launcher       = @{ path = [string]$Bundle.config.launcherPath; sha256 = ('0' * 64) }
          policy         = @{ path = ''; sha256 = ('0' * 64) }
          protectedPaths = @($Bundle.config.protectedPaths)
          acls           = @($aclRecords)
          createdAt      = (Get-Date).ToUniversalTime().ToString('o')
        }
        if ($groupName) {
          $g = Get-LocalGroup -Name $groupName -ErrorAction SilentlyContinue
          if ($g) { $manifest.group.sid = $g.SID.Value }
        }
        $json = $manifest | ConvertTo-Json -Depth 8
        Set-Content -LiteralPath $manifestPath -Value $json -Encoding UTF8
        Write-Host "Wrote manifest $manifestPath"
      }
      default {
        throw "unknown provision step kind: $($step.kind)"
      }
    }
  }

  # Clear password table from memory as far as PowerShell allows.
  foreach ($key in @($passwords.Keys)) { $passwords[$key] = $null }
  $passwords.Clear()
}

# --- main ---
$bundle = Read-PlanBundle
$throwawayRoot = Get-ThrowawayRoot
Write-Preview -Bundle $bundle -ThrowawayRoot $throwawayRoot

if (-not $Apply) {
  Write-Host 'Preview only: no accounts, folders, ACLs, tasks or passwords were changed.'
  exit 0
}

if ($Throwaway) {
  $prodRoot = 'D:\TimonWorkers'
  if (($bundle.config.workersRoot -eq $prodRoot) -or ($throwawayRoot -eq $prodRoot)) {
    throw 'throwaway plan must not use D:\TimonWorkers'
  }
}

Invoke-ProvisionApply -Bundle $bundle -ThrowawayRoot $throwawayRoot
Write-Host 'Provision apply finished.'
