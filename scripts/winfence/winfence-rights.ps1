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
