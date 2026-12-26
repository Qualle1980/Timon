/**
 * P16a §3.1: the inventory of every place the daemon runs a program.
 *
 * Static half: every production file that imports a process API or calls an
 * exec wrapper must stand in INVENTORY with its class. A new file without an
 * entry is red: whoever adds an execution decides, here, whether it is an
 * agent launch (Z, through the launch boundary) or something else.
 *
 * Classes: Z agent work through `fenceMissionCommand` / `gateTurn` /
 * `launchPrecheck`; O operator path (a person's session, as the maintainer); P plugin
 * code (allowlist, never an agent CLI); S the daemon itself with fixed
 * arguments; R refused for fenced missions (P16d replaces it on Windows).
 *
 * Z files are checked a second time: each must name the boundary it goes
 * through, so a Z entry cannot hide an ungated spawn.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

type Cls = 'Z' | 'O' | 'P' | 'S' | 'R';

/** The boundary a Z file must reference (one of them). */
const Z_BOUNDARY = /fenceMissionCommand|wrapMissionLaunch|launchPrecheck|gateTurn|fenceScriptCommand/;

const INVENTORY: Record<string, Cls> = {
  // ── Z: agent processes and programs an agent may have written ──────────
  'src/agent.ts': 'Z', // mission CLI (wrapMissionLaunch), turns (gateTurn)
  'src/resources.ts': 'Z', // fenceMissionCommand itself, probe of the scope wrapper
  'src/summary.ts': 'Z', // one-shot CLI (memory jobs, titles, summaries); Windows job + slot release via launch-confine.ts
  'src/session-one-shot.ts': 'Z', // one-shot through a session driver, launched (fenced, job, release) by summary.ts
  'src/pr-open.ts': 'Z', // the repository's own check-public-tree script (repo-script); job + slot release via launch-confine.ts
  'src/triggers/script-run.ts': 'Z', // approved trigger scripts (F1)
  'src/workflows/engine.ts': 'Z', // workflow script nodes (F1)
  // ── O: operator paths, a person's own session ──────────────────────────
  'src/slash.ts': 'O', // !`cmd` blocks only for an attended message
  'src/backends/account-login.ts': 'O',
  'src/provider-cli-install.ts': 'O',
  'src/terminal-host/pty.ts': 'O',
  'src/host/detached.ts': 'O',
  'src/host/detach-runner.ts': 'O',
  'src/host/generic.ts': 'O', // the host adapter: spawn/exec primitives every class uses
  'src/host/linux.ts': 'O',
  'src/host/darwin.ts': 'O',
  'src/host/reveal.ts': 'O',
  'src/host/desktop-session.ts': 'O',
  'src/deploy-hook.ts': 'O', // approved by the maintainer, only on SHAs Timon landed
  'src/orchestrator-self.ts': 'O',
  'src/project-demo.ts': 'O',
  'src/export.ts': 'O',
  'src/onboarding.ts': 'O',
  'src/tailscale-setup.ts': 'O',
  'src/tailnet-publish.ts': 'O',
  'src/web-access.ts': 'O',
  // A stdio MCP server a person declared with variables: the daemon starts it outside the mission's
  // tree, so it is not behind the mission's fence (upstream #1071; see TICKETS.md, P16a follow-up).
  'src/mcp-stdio-bridge.ts': 'O',
  'src/mcp-stdio-bridges.ts': 'O',
  // ── P: plugin code, allowlist, never an agent CLI ─────────────────────
  'src/plugins/context.ts': 'P',
  'src/plugins/install.ts': 'P',
  'src/plugins/preship-check.ts': 'P',
  'src/plugins/integration-service.ts': 'P', // its spawn is spawnAgent: a mission, through agent.ts
  'src/plugins-bundled/tts/index.ts': 'P',
  // ── S: the daemon itself, fixed arguments, data under its control ─────
  'src/backends/provider-binary.ts': 'S',
  'src/backends/provider-git.ts': 'S',
  'src/backends/types.ts': 'S', // type import only
  'src/backends/engine/legacy.ts': 'S', // type import only
  'src/backends/acp/transport.ts': 'S', // no production caller; Z when used
  'src/backends/acp/host-transport.ts': 'S',
  'src/browser-sessions.ts': 'S',
  'src/project-auto-pr.ts': 'S', // git -C <project> remote/rev-parse with fixed arguments; gh login through host/gh.ts
  'src/browser-upload-relay-runner.ts': 'S', // runs inside the mission's own fence
  'src/code-gate.ts': 'S',
  'src/docker.ts': 'S',
  'src/doctor.ts': 'S',
  'src/general-evidence.ts': 'S', // the General's research: git rev-parse / grep with fixed arguments
  'src/general-project-delete.ts': 'S', // read-only Git checks through the host adapter with fixed arguments
  'src/git-integration.ts': 'S',
  'src/git.ts': 'S',
  'src/evening-todos.ts': 'S', // read-only `git rev-parse` and `git log` of a project's merged commits, fixed arguments
  'src/leftover-park.ts': 'S', // read-only `git ls-files`: is a leftover tracked?
  'src/project-snapshot.ts': 'S', // git reads the project; writes only into its own throwaway repository in the backup folder
  'src/host/same-disk.ts': 'S', // one read-only PowerShell query of the disks and partitions, fixed script, with a time limit
  'src/night-shift.ts': 'S', // read-only `git for-each-ref` of the main branches before and after the night, fixed arguments
  'src/night-shift-result.ts': 'S', // ffprobe reads the length and size of the night's video, fixed arguments, path checked first
  'src/workday-finish.ts': 'S', // read-only git question whether a detached HEAD holds commits, fixed arguments
  'src/lessons.ts': 'S', // `git cat-file -e <sha>` with fixed arguments: is a lesson's commit in the repository
  'src/gitremote.ts': 'S',
  'src/grepai.ts': 'S',
  'src/merge-integrity.ts': 'S',
  'src/mission-handle.ts': 'S', // type import, process handle of a mission agent.ts launched
  'src/project-repos.ts': 'S',
  'src/built-in-browser.ts': 'S', // fixed probes of the browser's own requirements
  'src/host/browser-host-launcher.ts': 'S', // Timon's own executable with --browser-host
  'src/host/forge-pull-view.ts': 'S', // gh, fixed arguments
  'src/host/forge-scratch.ts': 'S', // git and ssh probes, fixed arguments
  'src/integration-cleanup-fixture.ts': 'S',
  'src/integration-cleanup.ts': 'S', // git plumbing on the daemon's own refs
  'src/integration-land.ts': 'S',
  'src/integration-poller.ts': 'S',
  'src/integration-preview.ts': 'S',
  'src/landing-branch-delete.ts': 'S',
  'src/repo-branches.ts': 'S',
  'src/fenced-landing.ts': 'S', // the daemon's own `git config --get` of the project's and its account's global commit identity, read-only
  'src/routines.ts': 'S', // the backup worker, Timon's own module
  'src/backup-check.ts': 'S', // the check worker after the backup, Timon's own module; tar through export.ts
  'src/series-integration.ts': 'S',
  'src/worktree-build-cache.ts': 'S',
  'src/worktree-fixture.ts': 'S',
  'src/provider-cli-versions.ts': 'S',
  'src/verification-loop.ts': 'S',
  'src/worktree-gc.ts': 'S',
  'src/worktree.ts': 'S', // R for Windows slots (P16d: prepare)
  'src/plugins-bundled/git/protected-branch.ts': 'S',
  'src/kernel/child-supervisor.ts': 'S',
  'src/license/fingerprint.ts': 'S',
  'src/host/binary-path.ts': 'S',
  'src/host/commit-charge.ts': 'S', // L1 admission: one fixed Get-CimInstance query, cached, no window
  'src/host/top-programs.ts': 'S', // L1 admission: one fixed tasklist / ps listing, cached, no window, only while a start waits for memory
  'src/host/fence.ts': 'S',
  'src/host/forge.ts': 'S',
  'src/host/gh.ts': 'S',
  'src/host/index.ts': 'S',
  'src/host/kill-tree.ts': 'S',
  'src/host/listen-port.ts': 'S',
  'src/host/mission-processes.ts': 'S',
  'src/host/os-credentials.ts': 'S',
  'src/host/owner-only.ts': 'S',
  'src/host/packaged-apply.ts': 'S',
  'src/host/packaged-runner.ts': 'S',
  'src/host/process-tree.ts': 'S',
  'src/host/systemd.ts': 'S',
  'src/host/types.ts': 'S',
  'src/host/windows-service-launcher.ts': 'S',
  'src/host/windows-fence-binary.ts': 'S', // --probe of the Windows fence launcher, fixed arguments, no window
  'src/host/windows-fence.ts': 'S', // the worker hull's probe/resolve with fixed arguments; a mission goes through fenceMissionCommand
  'src/host/recycle-bin.ts': 'S', // moves a path the person approved to the trash: hidden PowerShell with the paths in the environment, gio, osascript; never mission code
  'src/host/windows-drives.ts': 'S', // read-only PowerShell query of the logical disks (fixed arguments, no window), never mission code
  'src/host/windows-bundle.ts': 'S', // the daemon's own git (bundle create/verify/fetch) with the neutral -c, never mission code
  'src/host/windows-landing.ts': 'S', // the daemon's own git (fetch/update-ref/merge) with the neutral -c, never mission code
  'src/host/windows-acceptance-live.ts': 'S', // the operator's acceptance: the hull with fixed arguments, canary commands it writes itself
  'src/plugins-bundled/video-factory/studio-process.ts': 'S', // the video studio's fixed program (studio.mjs) with a fixed command list, no shell, never mission code
  'src/plugins-bundled/video-factory/flow-beat.ts': 'S', // the studio's fixed vocal-stripping script and ffmpeg with fixed argument lists, no shell, never mission code
  'src/plugins-bundled/mail/child.ts': 'S', // the mail module's fixed programs (the IMAP reader, the Microsoft 365 mail server): no shell, minimal environment, time limit
  'src/host/maintenance.ts': 'O', // person-only: schtasks /Run and the owner's configured publish/merge argv; never a mission
  'src/workday-end-tasks.ts': 'O', // person-only: a read-only Get-ScheduledTask query and the owner's configured scheduled task, fixed arguments; never a mission

  // ── R: refused for fenced missions ─────────────────────────────────────
  'src/host-tools/tools/git-run.ts': 'R', // refused for windows-account missions before any exec (P16d-7, fenceMechanism)
};

const SRC = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(SRC, '..');

const PROCESS_API = [
  /from ['"](node:)?child_process['"]/,
  /from ['"]node-pty['"]/,
  /from ['"]cross-spawn['"]/,
  /require\(['"](node:)?child_process['"]\)/,
  /getHost\(\)\.(spawn|exec|execAsync|execSync|spawnDetached)\b/,
  /\bhost\.(exec|execAsync|spawn|spawnDetached)\(/,
  /\bexecFileHost\b/,
  /\bexecFileAsync\b/,
  /\bexecAsync\(/,
  /promisify\((exec|execFile)\)/,
  /\bspawnSync\(/,
  /\bexecSync\(/,
  /\bpty\.spawn\(/,
];

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === 'node_modules' || name === '__fixtures__') continue;
      productionFiles(path, out);
    } else if (/\.(ts|mts|cts)$/.test(name) && !/\.test\.|\.d\.ts$|test-helpers|test-home/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

function executing(): string[] {
  return productionFiles(SRC)
    .filter((path) => PROCESS_API.some((re) => re.test(readFileSync(path, 'utf8'))))
    .map((path) => relative(ROOT, path).split('\\').join('/'))
    .sort();
}

test('every production file that runs a program stands in the inventory with its class (wrong: a new spawn site escaped the launch boundary)', () => {
  const missing = executing().filter((file) => !(file in INVENTORY));
  assert.deepEqual(missing, [], `add these files to INVENTORY with their class:\n${missing.join('\n')}`);
});

test('the inventory names no file that no longer runs a program (wrong: a stale entry hides a moved spawn)', () => {
  const live = new Set(executing());
  const stale = Object.keys(INVENTORY).filter((file) => !live.has(file));
  assert.deepEqual(stale, []);
});

test('every Z file goes through the launch boundary (wrong: an agent launch without decideLaunch)', () => {
  const ungated = Object.entries(INVENTORY)
    .filter(([, cls]) => cls === 'Z')
    .map(([file]) => file)
    .filter((file) => !Z_BOUNDARY.test(readFileSync(join(ROOT, file), 'utf8')));
  assert.deepEqual(ungated, []);
});

test('the plugin exec allowlist can never grant an agent CLI (wrong: a plugin launches claude as the maintainer)', async () => {
  const { execDeniedReason } = await import('./plugins/policy.js');
  for (const cli of ['claude', 'codex', 'grok', 'gemini', 'C:/tools/claude.exe', '/usr/local/bin/codex']) {
    assert.ok(execDeniedReason(cli), cli);
  }
});
