#Requires -Version 5.1
<#
.SYNOPSIS
  Move the slot roots of an existing Windows worker fence to the worker drive.

.DESCRIPTION
  Default is preview: without -Apply nothing on the machine changes.

  A fence provisioned before P16d-11 keeps its slot roots in a folder of the
  operator's data drive (D:\TimonWorkers\wN). Node asks every folder above a
  script for its attributes, the deny on D:\ refuses that for D:\ itself, and
  no MCP server of a mission starts. This script points the fence at a drive
  of its own instead (a fixed NTFS volume labelled TimonWorkers, W:\):

    <root>\            SYSTEM and the administrators full control, the operator read,
                       the worker group only "read attributes" on the root itself
                       (no listing, nothing created). Every other entry of the
                       drive root goes, the defaults for signed-in accounts too.
    <root>\wN          the slot account and the operator may change, like before
    <root>\runtime     Timon's MCP scripts: the operator writes, the worker group
                       reads and runs, no worker account changes anything

  and rewrites the manifest: every slot root, the runtime folder, and the ACL
  records of these paths (the records of the old slot roots go).

  Not touched: accounts, passwords, groups, scheduled tasks, the broker, its
  policies, the launcher, the readiness binding, the deny on the data drives,
  and the old slot folders (remove them yourself once nothing in them is needed;
  a mission that kept its own folder there starts a fresh conversation).

  Run it again at any time: what is already right is left as it is.

.PARAMETER Apply
  Perform the move. Requires an elevated administrator console. The operator runs this.

.PARAMETER TimonHome
  Timon home directory that holds winfence\manifest.json.

.PARAMETER WorkerRoot
  The new workers root. Default: the worker drive (a fixed NTFS volume labelled
  TimonWorkers, W: first). A whole drive is taken only when it carries that label.

.PARAMETER OperatorSid
  The SID Timon runs as. Default: the operator the slot brokers serve (read from
  their policy files), else the account that runs this script.
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [string]$TimonHome = $(if ($env:TIMON_HOME) { $env:TIMON_HOME } else { Join-Path $env:USERPROFILE '.timon' }),
  [string]$WorkerRoot = '',
  [string]$OperatorSid = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $ScriptDir 'winfence-rights.ps1')

$SlotFolders = @('repo', 'tmp', 'cache', 'missions')

function Test-IsAdministrator {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-PathSddl([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  try { return (Get-Acl -LiteralPath $Path).Sddl } catch { return '' }
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

# The operator a slot's broker serves, from its policy (NUL-separated fields: ..., 'operator', <SID>, ...).
function Get-PolicyOperatorSid($Manifest) {
  if (-not $Manifest.PSObject.Properties['policy'] -or -not $Manifest.policy.path) { return '' }
  foreach ($slot in @($Manifest.slots)) {
    $file = Join-Path ([string]$Manifest.policy.path) "$($slot.id).policy"
    if (-not (Test-Path -LiteralPath $file)) { continue }
    try {
      $fields = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($file)).Split([char]0)
      $at = [array]::IndexOf($fields, 'operator')
      if ($at -ge 0 -and $fields[$at + 1] -match '^S-1-[0-9-]+$') { return [string]$fields[$at + 1] }
    } catch { }
  }
  return ''
}

# --- main ---
$manifestPath = Join-Path $TimonHome 'winfence\manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) {
  throw "no manifest at $manifestPath - this fence was never provisioned (provision-winfence.ps1 sets up a new one on the worker drive)"
}
$manifest = (Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8) | ConvertFrom-Json
if ($manifest.PSObject.Properties['status'] -and $manifest.status -eq 'removed') {
  throw "the manifest at $manifestPath is marked removed - provision the fence again instead"
}
if (@($manifest.slots).Count -eq 0 -or -not $manifest.group.sid) { throw "the manifest at $manifestPath names no slot or no worker group" }

# No fallback to a folder of the data drive: that is where the slots come from.
$root = Resolve-FenceWorkerRoot -WorkerRoot $WorkerRoot -Fallback ''
$rootDir = $root.TrimEnd('\')
$runtime = "$rootDir\runtime"
$groupSid = [string]$manifest.group.sid
if (-not $OperatorSid) { $OperatorSid = Get-PolicyOperatorSid $manifest }
if (-not $OperatorSid) { $OperatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
if ($OperatorSid -notmatch '^S-1-[0-9-]+$') { throw "-OperatorSid is not a SID: $OperatorSid" }

# What each folder gets, in the order it is made.
$targets = New-Object System.Collections.Generic.List[object]
$targets.Add([pscustomobject]@{ path = $root; what = 'workers root'; folders = @(); entries = (Get-FenceAclEntries -Read @($OperatorSid) -Stat @($groupSid)) }) | Out-Null
foreach ($slot in @($manifest.slots)) {
  $slotRoot = "$rootDir\$($slot.id)"
  $targets.Add([pscustomobject]@{ path = $slotRoot; what = "slot $($slot.id) ($($slot.account))"; folders = @($SlotFolders | ForEach-Object { "$slotRoot\$_" })
      entries = (Get-FenceAclEntries -Write @([string]$slot.sid, $OperatorSid)) }) | Out-Null
}
$targets.Add([pscustomobject]@{ path = $runtime; what = 'MCP runtime'; folders = @(); entries = (Get-FenceAclEntries -Write @($OperatorSid) -Read @($groupSid)) }) | Out-Null

Write-Host 'Windows fence: move the slot roots to the worker drive'
Write-Host "Mode: $(if ($Apply) { 'APPLY' } else { 'PREVIEW (pass -Apply to change the machine)' })"
Write-Host "Manifest: $manifestPath"
Write-Host "Workers root: $root$(if (Get-FenceWorkerDrive $root) { ' (the worker drive)' } else { ' (a folder)' })"
Write-Host "Operator: $OperatorSid   Worker group: $groupSid"
Write-Host ''
Write-Host 'Slot roots:'
foreach ($slot in @($manifest.slots)) {
  $new = "$rootDir\$($slot.id)"
  $state = if ("$($slot.root)" -eq $new) { 'already there' } else { "from $($slot.root)" }
  Write-Host ("  {0}  {1}  ->  {2}  ({3})" -f $slot.id, $slot.account, $new, $state)
}
$hadRuntime = if ($manifest.PSObject.Properties['runtime']) { [string]$manifest.runtime } else { '' }
Write-Host "Runtime folder: $runtime$(if ($hadRuntime -eq $runtime) { ' (already in the manifest)' } else { ' (new in the manifest)' })"
Write-Host ''
Write-Host 'Folders and their protected DACL (SYSTEM and the administrators always in full):'
foreach ($t in $targets) {
  $exists = Test-Path -LiteralPath $t.path
  Write-Host ("  {0}  [{1}]{2}" -f $t.path, $t.what, $(if ($exists) { '' } else { '  (to create)' }))
  foreach ($e in @($t.entries | Where-Object { $_.sid -ne 'S-1-5-18' -and $_.sid -ne 'S-1-5-32-544' })) {
    Write-Host ("      {0}: {1}{2}" -f $e.sid, $e.rights, $(if ($e.children) { ', and all below' } else { ', this folder only' }))
  }
}
Write-Host ''
Write-Host 'Not touched: accounts, passwords, groups, tasks, broker, policies, launcher, binding, the deny on the data drives, the old slot folders.'

if (-not $Apply) {
  Write-Host 'Preview only: no folder, ACL or manifest was changed.'
  exit 0
}

if (-not (Test-IsAdministrator)) {
  throw 'move -Apply requires an elevated administrator console'
}
if (-not (Test-Path -LiteralPath $root)) {
  if (Get-FenceWorkerDrive $root) { throw "the worker drive $root is not mounted" }
  New-Item -ItemType Directory -Path $root -Force | Out-Null
}
# The accounts must be the ones the manifest names: an ACL for a SID nobody has would lock the slot out.
foreach ($slot in @($manifest.slots)) {
  $user = Get-LocalUser -Name $slot.account -ErrorAction SilentlyContinue
  if (-not $user) { throw "move refused: the account $($slot.account) of the manifest is missing on this machine" }
  if ($user.SID.Value -ne [string]$slot.sid) { throw "move refused: the live SID of $($slot.account) differs from the manifest" }
}

$records = New-Object System.Collections.Generic.List[object]
foreach ($t in $targets) {
  if (-not (Test-Path -LiteralPath $t.path)) { New-Item -ItemType Directory -Path $t.path -Force | Out-Null }
  $before = Get-PathSddl $t.path
  $did = Set-FenceProtectedAcl -Path $t.path -Entries $t.entries
  foreach ($folder in @($t.folders)) {
    if (-not (Test-Path -LiteralPath $folder)) { New-Item -ItemType Directory -Path $folder -Force | Out-Null }
  }
  Write-Host "ACL $($t.path) : $did"
  $records.Add([pscustomobject]@{ path = [string]$t.path; sddlBefore = $before; sddlAfter = (Get-PathSddl $t.path) }) | Out-Null
}

# The deny of the data drives never belongs on the worker drive; the data drives keep theirs.
Clear-FenceWorkerDriveDeny -WorkerRoots @($root)

$moved = Get-FenceMovedManifest -Manifest $manifest -WorkerRoot $root -AclRecords $records.ToArray()
if ($moved.changed) {
  $backup = "$manifestPath.before-move-$((Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ'))"
  Copy-Item -LiteralPath $manifestPath -Destination $backup
  $moved.manifest | Add-Member -NotePropertyName movedAt -NotePropertyValue ((Get-Date).ToUniversalTime().ToString('o')) -Force
  Write-Utf8NoBom -Path $manifestPath -Text ($moved.manifest | ConvertTo-Json -Depth 8)
  Write-Host "Wrote manifest $manifestPath (the one before: $backup)"
} else {
  Write-Host 'Manifest: already names these slot roots, the runtime folder and these ACLs (unchanged)'
}
foreach ($old in @($moved.oldRoots)) {
  Write-Host "Left in place: $old (remove it once nothing in it is needed)"
}
Write-Host 'Move apply finished. Next: timon doctor --accept-winfence (it checks the new roots through each slot).'
