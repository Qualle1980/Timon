# Windows fence operator scripts (P16c-2)

Admin scripts that provision, rotate, and uninstall the Windows worker fence.
They share one step list with `planProvision` in
`orchestrator/src/host/windows-fence-manifest.ts` via `plan-steps.json`.

## Safety

- **Default is preview.** Without `-Apply`, the scripts only print the plan.
  Nothing on the machine changes.
- Ahmad runs `-Apply` himself in an elevated administrator console.
- `-Throwaway` uses accounts `timon-test-w1` / `timon-test-w2` under a temp
  root (`%TEMP%\TimonFenceThrowaway`) and never touches `D:\TimonWorkers` or
  the operator profile.
- One-time passwords are shown once on the console host stream. They are never
  passed to `Write-*`, `Start-Transcript`, or written to a file.
- Write ACEs never name Everyone, Authenticated Users, Users, or their SIDs
  (`S-1-1-0`, `S-1-5-11`, `S-1-5-32-545`).

## Scripts

| Script | Purpose |
| --- | --- |
| `provision-winfence.ps1` | Create group, accounts, folders, ACLs, tasks, manifest |
| `rotate-winfence-password.ps1` | New passwords + re-register both tasks |
| `uninstall-winfence.ps1` | Reverse every provision step; refuse on manifest drift |

## Preview (safe)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\provision-winfence.ps1 -Throwaway
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\rotate-winfence-password.ps1 -Throwaway
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\uninstall-winfence.ps1 -Throwaway
```

## Apply (admin only, operator-run)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\provision-winfence.ps1 -Throwaway -Apply
# … acceptance tests …
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\uninstall-winfence.ps1 -Throwaway -Apply
```

Production (real accounts `timon-w1` / `timon-w2`, root `D:\TimonWorkers`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\provision-winfence.ps1 -Apply
```

## Shared plan JSON

```text
node scripts/winfence/export-plan.mjs
```

Regenerates `plan-steps.json` from `planProvision` (default + throwaway).
The PowerShell scripts read that file instead of hard-coding steps.
`scripts/winfence/scripts.test.mjs` fails when the JSON is stale.

## Manifest

Provision records SDDL before/after for each ACL step in
`TIMON_HOME\winfence\manifest.json`. Uninstall compares live SIDs and SDDL to
the manifest and refuses when they differ, then reverses steps in reverse
order (see v3 §6).

## Tests

```text
node --test scripts/winfence/scripts.test.mjs
```

Static checks only (safe on Ubuntu): no `Invoke-Expression`, no download
helpers, no `Set-ExecutionPolicy`, no Defender exclusion, no forbidden write
ACEs, no password logging, plan JSON freshness, uninstall reverse coverage.
