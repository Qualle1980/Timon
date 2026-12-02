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
| `move-winfence-slot-root.ps1` | Move the slot roots of an existing fence to the worker drive (P16d-11) |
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

Production (real accounts `timon-w1` / `timon-w2`; the workers root is the worker drive `W:` when it is mounted, see "The worker drive" below):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\provision-winfence.ps1 -Apply
```

## The General's slot (`wg`)

The default plan also provisions the General's own slot `wg` with the account
`timon-general`: every step a worker slot has (account, the groups
`timon-workers` and `timon-fence-deny`, folders, ACLs, task
`TimonWinfence-wg`, CLI copies), after `w3`. The throwaway plan has none.
Re-running the provision on a fence that has `w1`..`w3` keeps their accounts
and SIDs and adds `wg`; like every run, it sets new passwords for all slot
accounts, re-registers their tasks and restarts their brokers, so run it while
no mission is running, then `timon doctor --accept-winfence` again.

Timon uses the slot once `host.isolation.windows.generalSlot` is `"wg"`: the
General's missions then run there only (refused while `wg` is not
provisioned), and no other mission does. The main agent counts as the General:
a conversation the user holds with it runs in `wg`, while the work it hands out
(tasks, sub-agents, routines, workflow nodes) runs in the worker slots. Sign `timon-general` in to Claude
once, like a worker slot (see "Slot sign-in").

## The worker drive (P16d-11)

The slot roots lie on a drive of their own, not in a folder of the operator's
data drive. Node asks every folder above a script for its attributes
(`realpathSync`), the deny for `timon-fence-deny` on `D:\` refuses that for
`D:\` itself, and no MCP server of a mission started (`EPERM lstat 'D:\'`). A
separate drive needs no exception on the private one.

The worker drive is a fixed NTFS volume labelled `TimonWorkers` (a VHDX mounted
as `W:\`). `provision-winfence.ps1` takes it as the workers root when it is
there, else the folder `D:\TimonWorkers` as before; `-WorkerRoot <path>` names
another one. A whole drive is accepted only with that label: the root's own
DACL is replaced, which on any other drive would lock its owner's programs
out. The deny of the data drives is never set on a worker drive
(`Get-FenceDenyDrives`), and one found there is removed.

| Folder | SYSTEM, Administrators | Operator | `timon-workers` | Slot account |
| --- | --- | --- | --- | --- |
| `W:\` | full | read | read attributes, this folder only (no listing) | (group) |
| `W:\wN` | full | modify | none | modify (its own slot only) |
| `W:\runtime` | full | modify | read and run | (group) |

Every DACL is protected and holds exactly these entries: a drive root's
defaults for every signed-in account are gone, and no worker account can
create, delete or rename anything outside its own slot.

`W:\runtime` holds Timon's MCP scripts (`<runtime>\<16 hex of their SHA-256>\`,
published by the daemon, `orchestrator/src/host/windows-slot-runtime.ts`). They
used to be copied into each mission's folder in the slot, where the agent
could rewrite the permission tool it is asked through. The manifest names the
folder (`runtime`); a launch that needs the scripts is refused with a sentence
when it is missing, not writable for the daemon, or open to a worker account.

### Move an existing fence

```powershell
# Preview: the new slot roots, each folder's entries, what stays untouched.
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\move-winfence-slot-root.ps1 -TimonHome <TIMON_HOME>
# Apply (admin, operator-run). Run again at any time: what is right is left as it is.
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\winfence\move-winfence-slot-root.ps1 -TimonHome <TIMON_HOME> -Apply
```

It makes `W:\wN` (with `repo`, `tmp`, `cache`, `missions`) and `W:\runtime`,
sets the three DACLs above, and rewrites the manifest: slot roots, `runtime`,
and the ACL records (those of the old slot roots go; a copy of the manifest is
kept beside it). Accounts, passwords, groups, tasks, the broker and its
policies, the launcher, the binding and the deny on the data drives are not
touched. The old slot folders stay where they are; a mission that kept its own
folder there starts a fresh conversation. Then run the acceptance again
(`timon doctor --accept-winfence`): it loads a Node module from each slot root,
checks that the slot cannot list `W:\`, and that it reads the runtime folder
and can neither create, delete nor rename anything in it.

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
| codex-standalone | `<profile>\AppData\Local\Programs\OpenAI\Codex\bin` (when `codex.exe` is there) | `AppData\Local\Programs\OpenAI\Codex\bin` |

The npm codex copy is the native build, not the npm launcher: the worker broker
starts no `.cmd`, and the build needs no Node. The standalone row is the OpenAI
Codex app under Local Programs; a missing install is skipped. After the copy
list the script prints a version line for each of `codex` and `codex-standalone`
(`operator=` and each slot, with `(behind)` / `(ok)` when both parse).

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

Those `runas` lines need the slot account's password, and nobody has it: an
apply sets a new password for every slot account and replaces it again within
the same run (`rotate-password`), so a password printed during the run no
longer works. Sign in through the slot's broker instead.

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
node --test scripts/winfence/scripts.test.mjs scripts/winfence/worker-root.test.mjs scripts/winfence/slot-cli.test.mjs
```

`scripts.test.mjs`: static checks only (safe on Ubuntu): no `Invoke-Expression`, no download
helpers, no `Set-ExecutionPolicy`, no Defender exclusion, no forbidden write
ACEs, no password logging, plan JSON freshness, uninstall reverse coverage.

`worker-root.test.mjs` (P16d-11): the plan's ACL steps and the scripts' use of the
workers root (static), and on Windows the shared functions themselves: which
drives are denied, the protected DACLs on folders the test made, the manifest
of a moved fence, and the move's preview. `-Apply` is never run by a test.
