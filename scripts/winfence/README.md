# Windows fence operator scripts (P16c-2)

Admin scripts that provision, rotate, and uninstall the Windows worker fence.
They share one step list with `planProvision` in
`orchestrator/src/host/windows-fence-manifest.ts` via `plan-steps.json`.

## Safety

- **Default is preview.** Without `-Apply`, the scripts only print the plan.
  Nothing on the machine changes.
- The operator runs `-Apply` in an elevated administrator console.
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

## Abnahme und Rückbau

### Abnahme (readiness binding)

1. Provision with `provision-winfence.ps1` (preview, then `-Apply` as admin).
2. Run Lauf B (throwaway accounts) and Lauf C (real `timon-w1`/`timon-w2`) and
   keep the protocol files.
3. From a **local** CLI under the operator account (never a mission token):

```powershell
timon doctor --accept-winfence --run-c <lauf-c-protocol>
```

Without `--run-c` the binding is never written. A green self-test plus a green
Lauf C protocol writes `TIMON_HOME\winfence\binding.json`. After that,
unattended Windows defaults to `block` (explicit `TIMON_WINDOWS_UNATTENDED=warn`
still wins).

Protocol-only (no binding write), for reviews/:

```text
node scripts/winfence/accept.mjs --home <throwaway-TIMON_HOME>
```

### Sofortiger Rückweg (ohne Admin)

- `host.isolation.windows.enabled: false` — fence off on the next start.
- Delete `TIMON_HOME\winfence\binding.json` — fence never `ready`; default
  unattended mode returns to `warn`.
- `TIMON_WINDOWS_UNATTENDED=warn` — lifts `block` immediately, no restart.

### System-Rückbau (Admin, operator-run)

`uninstall-winfence.ps1` (reads the manifest, refuses on drift), in order:

1. Set `windows.enabled: false`, stop admission.
2. Drain or kill jobs; confirm none remain.
3. Quarantine unimported commits (`export` if the starter lives; else copy
   `wN\repo` under `TIMON_HOME\winfence\quarantine\`).
4. Disable/stop scheduled tasks; confirm no process with the starter image and
   a slot SID remains.
5. Restore ACLs from recorded SDDL.
6. Remove `D:\TimonWorkers` after review.
7. Delete tasks, profiles, accounts and the group by manifest SID.
8. Mark the manifest removed. P16a stays active.

## Tests

```text
node --test scripts/winfence/scripts.test.mjs
```

Static checks only (safe on Ubuntu): no `Invoke-Expression`, no download
helpers, no `Set-ExecutionPolicy`, no Defender exclusion, no forbidden write
ACEs, no password logging, plan JSON freshness, uninstall reverse coverage.
