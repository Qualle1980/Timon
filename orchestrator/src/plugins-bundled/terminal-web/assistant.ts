/**
 * The assistant of the web terminal: one program the owner names in the
 * settings (`TIMON_TERMINAL_ASSISTANT_SCRIPT`), opened from the top bar in a
 * terminal of its own.
 *
 * The path comes from the settings only, never from a request, and only a
 * signed-in person may write that setting (`settings/routes.ts`): the program
 * runs as the daemon's user, outside every agent fence.
 */
import { statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { findPwsh } from '../../host/powershell.js';
import { settingBool, settingStr } from '../../settings.js';

/**
 * Scope key of the assistant's session. A client cannot name it (the scopes it
 * may send are `project:` and `agent:`), so a plain shell never passes for it.
 */
export const ASSISTANT_SCOPE = 'assistant';

/** What the app is told: never the path. */
export type AssistantInfo = { name: string; autoOpen: boolean };

export function assistantScript(): string {
  return settingStr('TIMON_TERMINAL_ASSISTANT_SCRIPT').trim();
}

export function assistantInfo(): AssistantInfo | null {
  if (!assistantScript()) return null;
  return {
    name: settingStr('TIMON_TERMINAL_ASSISTANT_NAME').trim() || 'Assistant',
    autoOpen: settingBool('TIMON_TERMINAL_ASSISTANT_AUTO_OPEN'),
  };
}

export type AssistantProblem = 'unset' | 'not_absolute' | 'missing';

/** Why the configured program cannot be started; null when it can. */
export function assistantProblem(script: string): AssistantProblem | null {
  if (!script) return 'unset';
  if (!isAbsolute(script)) return 'not_absolute';
  try {
    return statSync(script).isFile() ? null : 'missing';
  } catch {
    return 'missing';
  }
}

/**
 * How the program is started. Windows cannot execute a script file on its own:
 * PowerShell runs a `.ps1` (7 when installed, as for the shells), `cmd` a batch
 * file. Elsewhere the file runs itself.
 */
export function assistantCommand(
  script: string,
  platform: NodeJS.Platform = process.platform,
  pwsh: () => string | null = findPwsh,
  comSpec: string | undefined = process.env.ComSpec,
): { shell: string; args: string[] } {
  if (platform === 'win32') {
    const ext = extname(script).toLowerCase();
    if (ext === '.ps1') {
      return {
        shell: pwsh() ?? 'powershell.exe',
        args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      };
    }
    // `call` keeps a quoted path intact: `cmd /c "path"` strips quotes in some cases.
    if (ext === '.cmd' || ext === '.bat') return { shell: comSpec || 'cmd.exe', args: ['/d', '/c', 'call', script] };
  }
  return { shell: script, args: [] };
}
