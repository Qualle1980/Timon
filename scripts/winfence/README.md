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
| `winfence-slot-cli.ps1` | Copy the agent CLIs into the slot profiles, list their hashes; run again to update |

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

## Slot CLIs (P16d-10)

A slot account reads neither the operator's profile nor a data drive, so each
slot runs its own copy of every agent CLI from its own profile. Timon maps the
operator's program onto the copy at launch (`slotProgram`) and refuses with a
sentence when a slot has none.

| CLI | Operator's program | Copy in the slot profile |
| --- | --- | --- |
| claude | `<profile>\.local\bin\claude.exe` | `.local\bin\claude.exe` |
| grok | `<profile>\.grok\bin\grok.exe` | `.grok\bin\grok.exe` |
| codex | the native build inside the npm package (`…\vendor\<target>`) | `.local\codex\` (whole folder: `bin\codex.exe`, `codex-path\rg.exe`, `codex-resources`) |

The codex copy is the native build, not the npm launcher: the worker broker
starts no `.cmd`, and the build needs no Node.

```powershell
# Preview: lists every file with its SHA-256 and what would happen (copy / update / unchanged).
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\winfence-slot-cli.ps1
# Copy or update (admin, operator-run). Also run by provision-winfence.ps1 -Apply.
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\winfence-slot-cli.ps1 -Apply
```

`-Apply` writes the list to `TIMON_HOME\winfence\slot-cli.json`. After a CLI
update on the operator's side, run it again: only files whose hash changed are
replaced.

### Slot sign-in

No sign-in is ever copied into a slot, and Timon never links the operator's own
sign-in file there. Each slot account signs in once per CLI, with a device code
confirmed in the browser; `winfence-slot-cli.ps1` prints the exact commands and
runs none of them:

```text
runas /user:timon-w1 "C:\Users\timon-w1\.local\bin\claude.exe auth login"
runas /user:timon-w1 "C:\Users\timon-w1\.grok\bin\grok.exe login --device-auth"
runas /user:timon-w1 "C:\Users\timon-w1\.local\codex\bin\codex.exe -c cli_auth_credentials_store=\"file\" login --device-auth"
```

Without the account's password, start the same program and arguments through
the slot's broker, the way Timon starts a mission (`timon-winfence.exe client
… launch <request>`); the device code is printed on its output.

codex must keep its sign-in in a file (`cli_auth_credentials_store="file"`,
`<slot profile>\.codex\auth.json`), grok keeps it in `<slot profile>\.grok\auth.json`.
A mission of these two gets its own CLI folder inside the slot
(`<slot>\missions\<mission>\home\<plugin>`), and Timon links the slot's sign-in
file into it, so a token the CLI refreshes is written to the one file every
mission of the slot shares. Making that link needs the right to create symbolic
links (Windows Developer Mode, or an elevated daemon); without it the file is
copied and the log says so. A slot that never signed in refuses the mission
with the command above.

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
