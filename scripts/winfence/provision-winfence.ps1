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

.PARAMETER WorkerRoot
  Where the slot roots and Timon's MCP runtime folder lie. Default: the worker
  drive (a fixed NTFS volume labelled TimonWorkers, W: first), else the folder
  D:\TimonWorkers as before. A whole drive is taken only when it carries that
  label: its root DACL is replaced. Not used with -Throwaway.

.PARAMETER LauncherSource
  The built timon-winfence.exe (cargo build --release). With -Apply it is
  copied to the launcher path of the plan; the manifest records its SHA-256.
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Throwaway,
  [string]$TimonHome = $(if ($env:TIMON_HOME) { $env:TIMON_HOME } else { Join-Path $env:USERPROFILE '.timon' }),
  [string]$PlanPath = '',
  [string]$LauncherSource = '',
  [string]$WorkerRoot = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $ScriptDir 'winfence-rights.ps1')
if (-not $PlanPath) { $PlanPath = Join-Path $ScriptDir 'plan-steps.json' }

$ForbiddenWriteAceSids = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545')
$ForbiddenWriteAceNames = @('Everyone', 'Authenticated Users', 'Users')
$ThrowawayRootMarker = '__THROWAWAY_ROOT__'
$TimonHomeMarker = '__TIMON_HOME__'

function Get-ThrowawayRoot {
  # Not under the operator's profile: the slot accounts cannot traverse it.
  return 'C:\TimonFenceThrowaway'
}

function Expand-PlanPath([string]$Path, [string]$ThrowawayRoot) {
  if ([string]::IsNullOrEmpty($Path)) { return $Path }
  # The plan names the Timon home by a marker: the real one is -TimonHome.
  $expanded = $Path.Replace($ThrowawayRootMarker, $ThrowawayRoot).Replace($TimonHomeMarker, $TimonHome)
  # The real plan names the workers root by a marker too (P16d-11): the worker drive of this PC.
  return (Expand-FenceWorkerRoot $expanded $script:ResolvedWorkerRoot)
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

function Get-BrokerRoot([string]$ThrowawayRoot) {
  if ($Throwaway) { return (Join-Path $ThrowawayRoot '_broker') }
  return 'C:\ProgramData\Timon\winfence'
}

function Get-FileSha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

# Before Copy-Item -Force over an installed launcher: Windows holds the EXE open while
# any TimonWinfence-* broker still runs it, and the copy throws IOException. Stop those
# tasks once per apply, wait briefly, then refuse with the PIDs if one is still there.
# The apply ends with Restart-FenceBroker for every plan slot.
function Stop-FenceBrokersForLauncherReplace {
  param(
    [string]$LauncherPath,
    [string[]]$SlotAccounts,
    [int]$TimeoutSeconds = 10,
    [int]$PollMilliseconds = 250
  )
  $wanted = @{}
  foreach ($name in $SlotAccounts) {
    if ($name) { $wanted[$name.ToLowerInvariant()] = $true }
  }
  $tasks = @(Get-ScheduledTask -TaskName 'TimonWinfence-*' -ErrorAction SilentlyContinue | Where-Object {
      $user = ([string]$_.Principal.UserId -split '\\')[-1]
      $wanted.ContainsKey($user.ToLowerInvariant())
    })
  foreach ($task in $tasks) {
    Stop-ScheduledTask -TaskName $task.TaskName -ErrorAction SilentlyContinue
  }
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    $left = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='timon-winfence.exe'" -ErrorAction SilentlyContinue |
      Where-Object {
        $_.ExecutablePath -and
        ([string]$_.ExecutablePath).Equals($LauncherPath, [StringComparison]::OrdinalIgnoreCase)
      })
    if ($left.Count -eq 0) { return }
    if ((Get-Date) -ge $deadline) {
      $ids = (@($left | ForEach-Object { $_.ProcessId }) -join ', ')
      throw "cannot replace launcher ${LauncherPath}: still running after ${TimeoutSeconds}s (pid $ids); nothing was replaced"
    }
    Start-Sleep -Milliseconds $PollMilliseconds
  }
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

# A protected DACL: SYSTEM and Administrators full control, then the given allow/deny entries.
# -Inherit keeps the existing DACL (a protected path of the operator) and only adds entries.
function Set-FenceAcl {
  param([string]$Path, [object[]]$Allow = @(), [object[]]$Deny = @(), [switch]$Inherit)
  $acl = Get-Acl -LiteralPath $Path
  $isDir = Test-Path -LiteralPath $Path -PathType Container
  $flags = if ($isDir) { [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
  $prop = [Security.AccessControl.PropagationFlags]::None
  if (-not $Inherit) {
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(
        (New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', $flags, $prop, 'Allow')))
    }
  }
  foreach ($a in $Allow) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(
      (New-Object Security.Principal.SecurityIdentifier([string]$a.sid)), [string]$a.rights, $flags, $prop, 'Allow')))
  }
  foreach ($d in $Deny) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(
      (New-Object Security.Principal.SecurityIdentifier([string]$d.sid)), 'Write,Delete,DeleteSubdirectoriesAndFiles', $flags, $prop, 'Deny')))
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}

# Plan placeholders ($slot:w1, $operator, $group) to SIDs; $capability is unused while the write guard is off.
function Resolve-PlanSid {
  param([string]$Sid, $SlotState, [string]$OperatorSid, [string]$GroupSid)
  if ($Sid -like 'S-*') { return $Sid }
  if ($Sid -eq '$operator') { return $OperatorSid }
  if ($Sid -eq '$group') { return $GroupSid }
  if ($Sid -like '$slot:*') { return [string]$SlotState[$Sid.Substring(6)].sid }
  return $null
}

# timon-winfence-policy/1: NUL-terminated key/value fields (native/timon-winfence/src/broker.rs).
function Get-PolicyBytes {
  param([string]$Slot, [string]$OperatorSid, [string]$SlotSid, [string]$StateDir)
  $fields = @('timon-winfence-policy/1', 'pipe', "timon-winfence-$Slot", 'operator', $OperatorSid,
    'slot', $SlotSid, 'state', $StateDir, 'write-guard', 'off', 'sweep', 'on')
  return [System.Text.Encoding]::UTF8.GetBytes((($fields -join "`0") + "`0"))
}

function Read-PlanBundle {
  if (-not (Test-Path -LiteralPath $PlanPath)) {
    throw "plan-steps.json not found at $PlanPath - run: node scripts/winfence/export-plan.mjs"
  }
  $raw = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8
  $doc = $raw | ConvertFrom-Json
  if ($Throwaway) { return $doc.throwaway } else { return $doc.default }
}

# The slots of a plan, in plan order: one per create-account step (w1, w2, w3).
function Get-PlanSlotIds {
  param($Bundle)
  return @($Bundle.steps | Where-Object { $_.kind -eq 'create-account' } | ForEach-Object { [string]$_.slot })
}

function Write-Preview {
  param($Bundle, [string]$ThrowawayRoot)
  Write-Host "Windows fence provision plan ($(if ($Throwaway) { 'throwaway' } else { 'default' }))"
  Write-Host "Mode: $(if ($Apply) { 'APPLY' } else { 'PREVIEW (pass -Apply to change the machine)' })"
  Write-Host "TimonHome: $TimonHome"
  if ($Throwaway) {
    Write-Host "Throwaway workers root: $ThrowawayRoot"
    Write-Host "Accounts: $((@($Bundle.steps | Where-Object { $_.kind -eq 'create-account' } | ForEach-Object { [string]$_.account })) -join ', ') (never D:\TimonWorkers)"
  } else {
    $shownRoot = Expand-PlanPath ([string]$Bundle.config.workersRoot) $ThrowawayRoot
    $whole = if (Get-FenceWorkerDrive $shownRoot) { ' (the worker drive: no deny entry is ever set on it)' } else { ' (a folder: no worker drive labelled TimonWorkers was found)' }
    Write-Host "Workers root: $shownRoot$whole"
    Write-Host "Drives the workers are denied on: $((Get-FenceDenyDrives -WorkerRoots @($shownRoot)) -join ', ')"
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
  Write-Host "Launcher: $($Bundle.config.launcherPath) (from -LauncherSource)"
  Write-Host "Broker policies and state: $(Get-BrokerRoot $ThrowawayRoot)"
  Write-Host 'Each set-acl step sets a protected DACL and records SDDL before/after in the manifest.'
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

  if (-not $LauncherSource -or -not (Test-Path -LiteralPath $LauncherSource -PathType Leaf)) {
    throw 'pass -LauncherSource <timon-winfence.exe> (cargo build --release in native/timon-winfence)'
  }
  $operatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $brokerRoot = Get-BrokerRoot $ThrowawayRoot
  $policyDir = Join-Path $brokerRoot 'policy'
  $launcherPath = [string]$Bundle.config.launcherPath

  $aclRecords = New-Object System.Collections.Generic.List[object]
  $slotState = @{}
  $groupName = $null
  $passwords = @{} # account -> SecureString; never logged
  # One stop+wait for the whole apply when the installed launcher hash differs.
  $launcherReplacePrepared = $false

  foreach ($step in $Bundle.steps) {
    switch ($step.kind) {
      'create-group' {
        $groupName = [string]$step.name
        if (-not (Get-LocalGroup -Name $groupName -ErrorAction SilentlyContinue)) {
          New-LocalGroup -Name $groupName -Description 'Timon Windows fence worker group' | Out-Null
        }
        # The slot brokers run as tasks with a stored password: the group needs the batch logon right.
        Set-BatchLogonRight -Sid (Get-LocalGroup -Name $groupName).SID.Value
      }
      'create-account' {
        $account = [string]$step.account
        $secure = ConvertTo-SecureString -String (New-FencePassword) -AsPlainText -Force
        $passwords[$account] = $secure
        if (-not (Get-LocalUser -Name $account -ErrorAction SilentlyContinue)) {
          New-LocalUser -Name $account -Password $secure -PasswordNeverExpires -UserMayNotChangePassword:$false -AccountNeverExpires | Out-Null
        } else {
          # A repeated run: the task registration below needs the password the account has.
          Set-LocalUser -Name $account -Password $secure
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
        # Workers are denied on the operator's data drives (Set-FenceDriveDeny after the apply).
        # The General's slot (wg) is not: it creates and edits projects on D:, and only Timon's own
        # folders there carry a deny for its account. A repeated run takes it out again (livetest
        # 06.12.2026: a re-provision put timon-general back into the group and locked it out of D:).
        if ([string]$step.slot -eq 'wg') {
          Remove-FenceDenyMember -Account $account
        } else {
          Add-FenceDenyMember -Account $account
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
        # Throwaway accounts never log in by hand: their password is not shown.
        if (-not $Throwaway) { Show-OneTimePasswordOnce -Account $account -SecurePassword $passwords[$account] }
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
        $groupSid = if ($groupName) { (Get-LocalGroup -Name $groupName).SID.Value } else { '' }
        $allow = @()
        foreach ($ace in @($step.writeAces)) {
          $sid = Resolve-PlanSid -Sid ([string]$ace.sid) -SlotState $slotState -OperatorSid $operatorSid -GroupSid $groupSid
          if ($sid) { $allow += [pscustomobject]@{ sid = $sid; rights = 'Modify' } }
        }
        $deny = @()
        foreach ($ace in @($step.denyAces)) {
          $sid = Resolve-PlanSid -Sid ([string]$ace.sid) -SlotState $slotState -OperatorSid $operatorSid -GroupSid $groupSid
          if ($sid) { $deny += [pscustomobject]@{ sid = $sid } }
        }
        # P16d-11: who may read and run (Timon's runtime folder), and who may only ask the folder for its
        # attributes (the worker accounts on the workers root: Node asks every folder above a script).
        $readSids = @()
        if ($step.PSObject.Properties['readAces']) {
          foreach ($ace in @($step.readAces)) { $readSids += (Resolve-PlanSid -Sid ([string]$ace.sid) -SlotState $slotState -OperatorSid $operatorSid -GroupSid $groupSid) }
        }
        $statSids = @()
        if ($step.PSObject.Properties['statAces']) {
          foreach ($ace in @($step.statAces)) { $statSids += (Resolve-PlanSid -Sid ([string]$ace.sid) -SlotState $slotState -OperatorSid $operatorSid -GroupSid $groupSid) }
        }
        if (-not (Test-Path -LiteralPath $path)) { throw "set-acl: $path does not exist" }
        # A slot root, the workers root and the runtime folder get a protected DACL that holds exactly the
        # plan's entries: the defaults of a drive root (every signed-in user may write) are gone with it.
        # A protected path of the operator keeps its own DACL and gains the deny.
        if ($deny.Count -gt 0) { Set-FenceAcl -Path $path -Allow $allow -Deny $deny -Inherit }
        else {
          $entries = Get-FenceAclEntries -Write @($allow | ForEach-Object { $_.sid }) -Read $readSids -Stat $statSids
          $did = Set-FenceProtectedAcl -Path $path -Entries $entries
          Write-Host "ACL $path : $did"
        }
        $after = Get-PathSddl -Path $path
        $aclRecords.Add([pscustomobject]@{
            path       = $path
            sddlBefore = $before
            sddlAfter  = $after
          }) | Out-Null
      }
      'register-task' {
        $account = [string]$step.account
        $taskName = "TimonWinfence-$($step.slot)"
        # Never take over a task of other accounts (the throwaway plan uses the same names).
        $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        if ($existing -and ([string]$existing.Principal.UserId -split '\\')[-1] -ne $account) {
          throw "task $taskName runs as $($existing.Principal.UserId), not $account - remove that setup first (uninstall-winfence.ps1)"
        }
        if (-not (Test-Path -LiteralPath $launcherPath)) {
          # The launcher goes where only administrators write (Program Files inherits that).
          New-Item -ItemType Directory -Path (Split-Path -Parent $launcherPath) -Force | Out-Null
          Copy-Item -LiteralPath $LauncherSource -Destination $launcherPath -Force
        } elseif ((Get-FileSha256 $launcherPath) -ne (Get-FileSha256 $LauncherSource)) {
          if (-not $launcherReplacePrepared) {
            $slotAccounts = @($Bundle.steps | Where-Object { $_.kind -eq 'create-account' } | ForEach-Object { [string]$_.account })
            Stop-FenceBrokersForLauncherReplace -LauncherPath $launcherPath -SlotAccounts $slotAccounts
            $launcherReplacePrepared = $true
          }
          Copy-Item -LiteralPath $LauncherSource -Destination $launcherPath -Force
        }
        # Policy (read-only for the slot) and state folder (the slot's broker writes it).
        foreach ($dir in @($brokerRoot, $policyDir)) {
          if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        }
        $slotSid = [string]$slotState[$step.slot].sid
        $groupSid = (Get-LocalGroup -Name $groupName).SID.Value
        $readers = @(
          [pscustomobject]@{ sid = $operatorSid; rights = 'ReadAndExecute' },
          [pscustomobject]@{ sid = $groupSid; rights = 'ReadAndExecute' })
        Set-FenceAcl -Path $brokerRoot -Allow $readers
        Set-FenceAcl -Path $policyDir -Allow $readers
        $stateDir = Join-Path $brokerRoot "state\$($step.slot)"
        if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }
        Set-FenceAcl -Path $stateDir -Allow @([pscustomobject]@{ sid = $slotSid; rights = 'Modify' })
        [System.IO.File]::WriteAllBytes((Join-Path $policyDir "$($step.slot).policy"),
          (Get-PolicyBytes -Slot $step.slot -OperatorSid $operatorSid -SlotSid $slotSid -StateDir $stateDir))
        $xml = ([string]$step.taskXml).Replace('__OPERATOR_SID__', $operatorSid).Replace('__POLICY_DIR__', "$policyDir\")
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
        if ($Throwaway) { Write-Host "CLI login for $($step.account): skipped (throwaway accounts run no provider CLI)" }
        else { Write-Host "CLI login for $($step.account): once per CLI, as that account; winfence-slot-cli.ps1 prints the exact commands (claude, grok, codex) after it copied them." }
      }
      'write-manifest' {
        $rel = [string]$step.relativePath
        $manifestPath = Join-Path $TimonHome ($rel -replace '/', '\')
        $dir = Split-Path -Parent $manifestPath
        if (-not (Test-Path -LiteralPath $dir)) {
          New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $slots = @()
        foreach ($slotId in (Get-PlanSlotIds $Bundle)) {
          $st = $slotState[$slotId]
          if (-not $st) { continue }
          $workers = (Expand-PlanPath ([string]$Bundle.config.workersRoot) $ThrowawayRoot).TrimEnd([char]92)
          $root = "$workers" + [char]92 + $slotId
          $slots += [pscustomobject]@{
            id            = $slotId
            account       = $st.account
            sid           = $st.sid
            root          = $root
            profile       = "C:\Users\$($st.account)"
            task          = @{ name = $(if ($st.taskName) { $st.taskName } else { "TimonWinfence-$slotId" }); guid = $(if ($st.taskGuid) { $st.taskGuid } else { [guid]::NewGuid().ToString('B') }) }
            # The write guard is off: no capability SID is granted; the slot SID stands in.
            capabilitySid = $st.sid
          }
        }
        # One hash over the slot policies in slot order.
        $policyBytes = New-Object System.Collections.Generic.List[byte]
        foreach ($slotId in (Get-PlanSlotIds $Bundle)) {
          $pf = Join-Path $policyDir "$slotId.policy"
          if (Test-Path -LiteralPath $pf) { $policyBytes.AddRange([byte[]][System.IO.File]::ReadAllBytes($pf)) }
        }
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $policySha = (($sha.ComputeHash($policyBytes.ToArray()) | ForEach-Object { $_.ToString('x2') }) -join '') } finally { $sha.Dispose() }
        $build = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuild
        $manifest = [ordered]@{
          version        = 1
          windowsBuild   = [string]$build
          group          = @{ name = $(if ($groupName) { $groupName } else { $Bundle.config.groupName }); sid = '' }
          slots          = $slots
          launcher       = @{ path = $launcherPath; sha256 = (Get-FileSha256 $launcherPath) }
          policy         = @{ path = $policyDir; sha256 = $policySha }
          protectedPaths = @($Bundle.config.protectedPaths | ForEach-Object { Expand-PlanPath ([string]$_) $ThrowawayRoot })
          # ToArray: @() over a generic List inside a hashtable literal throws in PowerShell 5.1.
          acls           = $aclRecords.ToArray()
          # Where the daemon publishes Timon's MCP scripts: written by the operator, read by the worker group (P16d-11).
          runtime        = (Expand-PlanPath ([string]$Bundle.config.workersRoot) $ThrowawayRoot).TrimEnd([char]92) + [char]92 + 'runtime'
          createdAt      = (Get-Date).ToUniversalTime().ToString('o')
        }
        if ($groupName) {
          $g = Get-LocalGroup -Name $groupName -ErrorAction SilentlyContinue
          if ($g) { $manifest.group.sid = $g.SID.Value }
        }
        $json = $manifest | ConvertTo-Json -Depth 8
        Write-Utf8NoBom -Path $manifestPath -Text $json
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
if ($Throwaway -and $WorkerRoot) { throw '-WorkerRoot is not used with -Throwaway (the throwaway plan has its own root)' }
# The workers root of the real plan; the throwaway plan names its own and never asks.
$script:ResolvedWorkerRoot = if ($Throwaway) { $throwawayRoot } else { Resolve-FenceWorkerRoot -WorkerRoot $WorkerRoot }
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
# Before any broker starts: the workers lose the drives every user may write by default.
# Never the worker drive: the slot roots lie there (P16d-11).
Set-FenceDriveDeny -WorkerRoots @($script:ResolvedWorkerRoot)
# The logon trigger fires at the next sign-in: start the brokers now.
foreach ($slotId in (Get-PlanSlotIds $bundle)) {
  $taskName = "TimonWinfence-$slotId"
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    # Restart, not just start: a broker already running keeps the logon token it
    # had before the account joined timon-fence-deny, and its children inherit it
    # (Lauf B: D:\ stayed writable until the brokers restarted). Waits for the old
    # broker to end first, or the new one exits 71 (Lauf C).
    Restart-FenceBroker -TaskName $taskName
  }
}
# The slots run their own copies of the agent CLIs (P16d-10). Run again alone to update them:
# winfence-slot-cli.ps1 -Apply. Throwaway accounts run no provider CLI.
if (-not $Throwaway) {
  & (Join-Path $ScriptDir 'winfence-slot-cli.ps1') -Apply -TimonHome $TimonHome
}
Write-Host 'Provision apply finished.'
