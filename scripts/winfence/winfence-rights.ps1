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
function Get-FenceDenyDrives {
  $system = $env:SystemDrive.TrimEnd('\')
  @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.DeviceID -ne $system } | ForEach-Object { "$($_.DeviceID)\" })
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

# Full deny for the group on each drive root, inherited by everything below.
# Windows rewrites the inherited entries of the whole drive once (minutes on a
# large drive); folders with their own protected DACL (a slot root) keep it.
function Set-FenceDriveDeny([switch]$Remove) {
  foreach ($drive in Get-FenceDenyDrives) {
    $has = (Get-Acl -LiteralPath $drive).Access | Where-Object { $_.AccessControlType -eq 'Deny' -and "$($_.IdentityReference)" -like "*\$FenceDenyGroup" -and -not $_.IsInherited }
    if ($Remove) {
      if ($has) { & icacls.exe $drive /remove:d $FenceDenyGroup /C /Q | Out-Null; Write-Host "Removed the deny for $FenceDenyGroup on $drive" }
    } elseif (-not $has) {
      & icacls.exe $drive /deny "${FenceDenyGroup}:(OI)(CI)F" /C /Q | Out-Null
      Write-Host "Set the deny for $FenceDenyGroup on $drive"
    }
  }
}
