#Requires -Version 5.1
# Shared by provision-winfence.ps1 and uninstall-winfence.ps1 (dot-sourced).

# Adds (or with -Remove drops) one SID in the "Log on as a batch job" right: a task with
# LogonType Password never starts without it, and Task Scheduler logs nothing.
function Set-BatchLogonRight {
  param([string]$Sid, [switch]$Remove)
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("timon-winfence-rights-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $inf = Join-Path $tmp 'export.inf'
    & secedit.exe /export /cfg $inf /areas USER_RIGHTS | Out-Null
    $line = (Get-Content -LiteralPath $inf | Where-Object { $_ -like 'SeBatchLogonRight*' } | Select-Object -First 1)
    $entries = if ($line) { @(($line -split '=', 2)[1].Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }) } else { @() }
    # secedit exports a resolvable account by name, the rest as *SID: compare as SIDs.
    $entries = @($entries | ForEach-Object {
        if ($_.StartsWith('*')) { $_ } else {
          $name = $_
          try { '*' + (New-Object Security.Principal.NTAccount($name)).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $name }
        }
      })
    $entry = "*$Sid"
    if ($Remove) { $entries = @($entries | Where-Object { $_ -ne $entry }) }
    elseif ($entries -notcontains $entry) { $entries += $entry }
    else { return }
    $cfg = Join-Path $tmp 'apply.inf'
    $text = "[Unicode]`r`nUnicode=yes`r`n[Version]`r`nsignature=`"`$CHICAGO`$`"`r`nRevision=1`r`n[Privilege Rights]`r`nSeBatchLogonRight = $($entries -join ',')`r`n"
    [System.IO.File]::WriteAllText($cfg, $text, [System.Text.Encoding]::Unicode)
    & secedit.exe /configure /db (Join-Path $tmp 'apply.sdb') /cfg $cfg /areas USER_RIGHTS /quiet | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "secedit could not change SeBatchLogonRight (exit $LASTEXITCODE)" }
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# The group every worker account joins, test or real: denied on the operator's data drives.
$FenceDenyGroup = 'timon-fence-deny'

# Fixed drives other than the system drive. Their roots let every authenticated
# user create and change files below (Windows default), so a worker could write
# the operator's projects and read the vault (measured in Lauf B). The system
# drive keeps its own defaults: profiles and Program Files are closed already.
#
# The broker processes a slot task started: timon-winfence.exe with the task's own
# arguments. A process whose command line cannot be read counts as the slot's: the
# caller waits for it rather than start a second broker beside it.
function Get-FenceBrokerProcess([string]$TaskName) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
  $arguments = [string](@($task.Actions)[0].Arguments)
  @(Get-CimInstance -ClassName Win32_Process -Filter "Name='timon-winfence.exe'" | Where-Object {
      (-not $_.CommandLine) -or ([string]$_.CommandLine).Contains($arguments)
    })
}

# Restarts a slot's broker task. Stop-ScheduledTask returns before the old broker has
# ended; a broker started while the old one still holds broker-state exits 71
# ("cannot hold the state file", Lauf C 30.11.). Start only once the old one is gone,
# and refuse instead of starting a broker that is bound to fail.
function Restart-FenceBroker {
  param([string]$TaskName, [int]$TimeoutSeconds = 30, [int]$PollMilliseconds = 250)
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    $state = [string](Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop).State
    $left = @(Get-FenceBrokerProcess -TaskName $TaskName)
    if ($state -ne 'Running' -and $left.Count -eq 0) { break }
    if ((Get-Date) -ge $deadline) {
      $ids = ($left | ForEach-Object { $_.ProcessId }) -join ', '
      throw "$TaskName still running $TimeoutSeconds s after Stop-ScheduledTask (task state $state, broker pid $ids): not started again, a second broker would exit 71 (cannot hold the state file)"
    }
    Start-Sleep -Milliseconds $PollMilliseconds
  }
  Start-ScheduledTask -TaskName $TaskName
}

# Never the worker drive (P16d-11): the slot roots lie there, and the deny on a
# drive root also refuses the worker accounts the root's own attributes, which
# Node asks of every folder above a script (EPERM lstat, no MCP server starts).
# A drive is left out when it is named in -WorkerRoots as a whole drive, and
# whenever its volume is labelled TimonWorkers, whatever the caller passed.
function Get-FenceDenyDrives {
  param([string[]]$WorkerRoots = @())
  $system = $env:SystemDrive.TrimEnd('\')
  $spared = @(Get-FenceWorkerVolumes)
  foreach ($root in $WorkerRoots) {
    $drive = Get-FenceWorkerDrive $root
    if ($drive) { $spared += $drive }
  }
  @(Get-FenceFixedDisks | Where-Object { $_.DeviceID -ne $system } | ForEach-Object { "$($_.DeviceID)\" } | Where-Object { $spared -notcontains $_ })
}

function Add-FenceDenyMember([string]$Account) {
  if (-not (Get-LocalGroup -Name $FenceDenyGroup -ErrorAction SilentlyContinue)) {
    New-LocalGroup -Name $FenceDenyGroup -Description 'Timon fence: workers denied on D:' | Out-Null
  }
  $members = @(Get-LocalGroupMember -Group $FenceDenyGroup -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  if (-not ($members | Where-Object { $_ -like "*\$Account" -or $_ -eq $Account })) {
    Add-LocalGroupMember -Group $FenceDenyGroup -Member $Account
  }
}

function Remove-FenceDenyMember([string]$Account) {
  if (-not (Get-LocalGroup -Name $FenceDenyGroup -ErrorAction SilentlyContinue)) { return }
  $members = @(Get-LocalGroupMember -Group $FenceDenyGroup -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  if ($members | Where-Object { $_ -like "*\$Account" -or $_ -eq $Account }) {
    Remove-LocalGroupMember -Group $FenceDenyGroup -Member $Account
  }
}

# Full deny for the group on each drive root, inherited by everything below.
# Windows rewrites the inherited entries of the whole drive once (minutes on a
# large drive); folders with their own protected DACL (a slot root) keep it.
function Test-FenceDriveDeny([string]$Drive) {
  $has = (Get-Acl -LiteralPath $Drive).Access | Where-Object { $_.AccessControlType -eq 'Deny' -and "$($_.IdentityReference)" -like "*\$FenceDenyGroup" -and -not $_.IsInherited }
  return [bool]$has
}

function Set-FenceDriveDeny {
  param([switch]$Remove, [string[]]$WorkerRoots = @())
  foreach ($drive in (Get-FenceDenyDrives -WorkerRoots $WorkerRoots)) {
    $has = Test-FenceDriveDeny $drive
    if ($Remove) {
      if ($has) { & icacls.exe $drive /remove:d $FenceDenyGroup /C /Q | Out-Null; Write-Host "Removed the deny for $FenceDenyGroup on $drive" }
    } elseif (-not $has) {
      & icacls.exe $drive /deny "${FenceDenyGroup}:(OI)(CI)F" /C /Q | Out-Null
      Write-Host "Set the deny for $FenceDenyGroup on $drive"
    }
  }
  # A deny an earlier run left on the worker drive is taken away: nothing of the workers runs under it.
  Clear-FenceWorkerDriveDeny -WorkerRoots $WorkerRoots
}

# Removes the deny entry from every worker drive (a whole drive named in -WorkerRoots, or a volume
# labelled TimonWorkers). The data drives are not touched.
function Clear-FenceWorkerDriveDeny {
  param([string[]]$WorkerRoots = @())
  $drives = @(Get-FenceWorkerVolumes)
  foreach ($root in $WorkerRoots) {
    $drive = Get-FenceWorkerDrive $root
    if ($drive -and ($drives -notcontains $drive)) { $drives += $drive }
  }
  foreach ($drive in $drives) {
    if ((Test-Path -LiteralPath $drive) -and (Test-FenceDriveDeny $drive)) {
      & icacls.exe $drive /remove:d $FenceDenyGroup /C /Q | Out-Null
      Write-Host "Removed the deny for $FenceDenyGroup on the worker drive $drive"
    }
  }
}

# --- The workers root (P16d-11) -------------------------------------------------
# The slot roots lie on a drive of their own (a VHDX mounted as W:\, labelled
# TimonWorkers) instead of in a folder of the operator's data drive.

$FenceWorkerVolumeLabel = 'TimonWorkers'
$FenceWorkerRootMarker = '__WORKER_ROOT__'
$FenceLegacyWorkerRoot = 'D:\TimonWorkers'

# 'W:\' for 'w:' or 'W:\'; 'D:\TimonWorkers' for 'D:\TimonWorkers\'. Throws on anything but a local absolute path.
function Format-FenceRoot([string]$Path) {
  $p = "$Path".Trim().Replace('/', '\')
  if ($p -notmatch '^[A-Za-z]:(\\|$)' -or $p -match '\\\.\.(\\|$)') { throw "the workers root must be a local absolute path, got '$Path'" }
  $p = $p.TrimEnd('\')
  if ($p.Length -eq 2) { return $p.ToUpperInvariant() + '\' }
  return $p.Substring(0, 1).ToUpperInvariant() + $p.Substring(1)
}

# 'W:\' when the root is a whole drive, else $null.
function Get-FenceWorkerDrive([string]$Root) {
  if (-not $Root) { return $null }
  $r = Format-FenceRoot $Root
  if ($r.Length -eq 3) { return $r }
  return $null
}

function Get-FenceFixedDisks {
  @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3')
}

# Roots of the fixed NTFS volumes labelled TimonWorkers (never the system drive).
function Get-FenceWorkerVolumes {
  $system = $env:SystemDrive.TrimEnd('\')
  @(Get-FenceFixedDisks | Where-Object { $_.DeviceID -ne $system -and "$($_.VolumeName)" -eq $FenceWorkerVolumeLabel -and "$($_.FileSystem)" -eq 'NTFS' } | ForEach-Object { "$($_.DeviceID)\" })
}

# The workers root of this PC: -WorkerRoot when given, else the worker drive (W:\ first), else $Fallback.
# A whole drive is taken only when it is the labelled worker volume: the root's own DACL is replaced,
# which on a drive that holds anything else would lock its owner's programs out.
function Resolve-FenceWorkerRoot {
  param([string]$WorkerRoot, [string]$Fallback = $FenceLegacyWorkerRoot)
  $volumes = @(Get-FenceWorkerVolumes)
  if ($WorkerRoot) {
    $root = Format-FenceRoot $WorkerRoot
    $drive = Get-FenceWorkerDrive $root
    if ($drive -and ($volumes -notcontains $drive)) {
      throw "$drive is not a worker drive: only a fixed NTFS volume labelled $FenceWorkerVolumeLabel is taken as a whole (label it so, or name a folder such as $($drive)TimonWorkers)"
    }
    return $root
  }
  if ($volumes -contains 'W:\') { return 'W:\' }
  if ($volumes.Count -gt 0) { return $volumes[0] }
  if (-not $Fallback) { throw "no worker drive found (a fixed NTFS volume labelled $FenceWorkerVolumeLabel): mount it, or pass -WorkerRoot" }
  return (Format-FenceRoot $Fallback)
}

# A path of the plan with the workers root in place of its marker.
function Expand-FenceWorkerRoot([string]$Path, [string]$Root) {
  if ([string]::IsNullOrEmpty($Path) -or -not $Path.Contains($FenceWorkerRootMarker)) { return $Path }
  $out = $Path.Replace($FenceWorkerRootMarker, (Format-FenceRoot $Root).TrimEnd('\'))
  if ($out.Length -eq 2) { return $out + '\' }
  return $out
}

# The DACL as a comparable text: its protection and its entries, whatever their order.
function Get-FenceDaclKey([string]$Sddl) {
  if ("$Sddl" -notmatch 'D:([A-Z]*)((\([^)]*\))*)') { return '' }
  $protected = if ($Matches[1].Contains('P')) { 'P' } else { '-' }
  $aces = @([regex]::Matches($Matches[2], '\([^)]*\)') | ForEach-Object { $_.Value.ToUpperInvariant() } | Sort-Object -Unique)
  return "$protected|$($aces -join '')"
}

# Replaces the DACL of $Path by a protected one that holds exactly $Entries (sid, rights, and
# children = $true for "this folder, subfolders and files", $false for this folder only). Only the
# DACL is written, never the owner: a drive root may be owned by SYSTEM, which Set-Acl would try
# to set again and fail. Returns 'unchanged' when the DACL already holds exactly these entries.
function Set-FenceProtectedAcl {
  param([string]$Path, [object[]]$Entries)
  $item = Get-Item -LiteralPath $Path -Force
  $isDir = [bool]$item.PSIsContainer
  $want = if ($isDir) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
  $want.SetAccessRuleProtection($true, $false)
  foreach ($e in $Entries) {
    $flags = if ($isDir -and $e.children) { [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
    $rule = New-Object Security.AccessControl.FileSystemAccessRule(
      (New-Object Security.Principal.SecurityIdentifier([string]$e.sid)), ([Security.AccessControl.FileSystemRights][string]$e.rights),
      $flags, ([Security.AccessControl.PropagationFlags]::None), ([Security.AccessControl.AccessControlType]::Allow))
    $want.AddAccessRule($rule)
  }
  $section = [Security.AccessControl.AccessControlSections]::Access
  $wantSddl = $want.GetSecurityDescriptorSddlForm($section)
  $acl = $item.GetAccessControl($section)
  if ((Get-FenceDaclKey $acl.GetSecurityDescriptorSddlForm($section)) -eq (Get-FenceDaclKey $wantSddl)) { return 'unchanged' }
  $acl.SetSecurityDescriptorSddlForm($wantSddl, $section)
  $item.SetAccessControl($acl)
  return 'set'
}

# Puts the DACL of a recorded SDDL back (uninstall). The owner is left as it is: provisioning never changed it.
function Restore-FenceDacl([string]$Path, [string]$Sddl) {
  $section = [Security.AccessControl.AccessControlSections]::Access
  $item = Get-Item -LiteralPath $Path -Force
  $acl = $item.GetAccessControl($section)
  $acl.SetSecurityDescriptorSddlForm($Sddl, $section)
  $item.SetAccessControl($acl)
}

# The entries of one set-acl step without a deny: SYSTEM and the administrators in full, then what the
# plan names. -Write: Modify, -Read: read and run, both on the folder and all below; -Stat: read
# attributes and synchronize on the folder itself only (a program may ask it for its attributes, never list it).
function Get-FenceAclEntries {
  param([string[]]$Write = @(), [string[]]$Read = @(), [string[]]$Stat = @())
  $entries = @(
    [pscustomobject]@{ sid = 'S-1-5-18'; rights = 'FullControl'; children = $true },
    [pscustomobject]@{ sid = 'S-1-5-32-544'; rights = 'FullControl'; children = $true })
  foreach ($sid in $Write) { if ($sid) { $entries += [pscustomobject]@{ sid = $sid; rights = 'Modify'; children = $true } } }
  foreach ($sid in $Read) { if ($sid) { $entries += [pscustomobject]@{ sid = $sid; rights = 'ReadAndExecute'; children = $true } } }
  foreach ($sid in $Stat) { if ($sid) { $entries += [pscustomobject]@{ sid = $sid; rights = 'ReadAttributes, Synchronize'; children = $false } } }
  return $entries
}

# The manifest after its slots moved to $WorkerRoot: every slot root is <root>\<id>, the runtime folder is
# named, and the ACL records of the old slot roots give way to $AclRecords (path, sddlBefore, sddlAfter).
# A record that exists keeps its sddlBefore: a second run must not record the fence's own DACL as the
# state to go back to. Accounts, SIDs, tasks, launcher, policy and protected paths are not touched.
# Returns the manifest, whether anything changed, and the slot roots that were left.
function Get-FenceMovedManifest {
  param($Manifest, [string]$WorkerRoot, [object[]]$AclRecords = @())
  $root = (Format-FenceRoot $WorkerRoot).TrimEnd('\')
  $changed = $false
  $oldRoots = @()
  foreach ($slot in @($Manifest.slots)) {
    $new = "$root\$($slot.id)"
    if ("$($slot.root)" -ne $new) {
      $oldRoots += "$($slot.root)".TrimEnd('\')
      $slot.root = $new
      $changed = $true
    }
  }
  $runtime = "$root\runtime"
  if (-not $Manifest.PSObject.Properties['runtime']) {
    $Manifest | Add-Member -NotePropertyName runtime -NotePropertyValue $runtime
    $changed = $true
  } elseif ("$($Manifest.runtime)" -ne $runtime) {
    $Manifest.runtime = $runtime
    $changed = $true
  }
  $kept = New-Object System.Collections.Generic.List[object]
  foreach ($record in @($Manifest.acls)) {
    if (-not $record -or -not $record.path) { continue }
    $path = "$($record.path)".TrimEnd('\')
    $gone = $false
    foreach ($old in $oldRoots) {
      if ($path -ieq $old -or $path.StartsWith("$old\", [StringComparison]::OrdinalIgnoreCase)) { $gone = $true }
    }
    if ($gone) { $changed = $true } else { $kept.Add($record) | Out-Null }
  }
  foreach ($record in $AclRecords) {
    $have = $null
    foreach ($k in $kept) { if ("$($k.path)".TrimEnd('\') -ieq "$($record.path)".TrimEnd('\')) { $have = $k } }
    if (-not $have) {
      $kept.Add([pscustomobject]@{ path = [string]$record.path; sddlBefore = [string]$record.sddlBefore; sddlAfter = [string]$record.sddlAfter }) | Out-Null
      $changed = $true
    } elseif ("$($have.sddlAfter)" -ne "$($record.sddlAfter)") {
      $have.sddlAfter = [string]$record.sddlAfter
      $changed = $true
    }
  }
  $Manifest.acls = $kept.ToArray()
  return [pscustomobject]@{ manifest = $Manifest; changed = $changed; oldRoots = $oldRoots }
}
