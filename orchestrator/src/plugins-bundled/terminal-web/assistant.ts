/**
 * The assistant of the web terminal: one program the owner names in the
 * settings (`TIMON_TERMINAL_ASSISTANT_SCRIPT`), opened from the top bar in a
 * terminal of its own.
 *
 * The path comes from the settings only, never from a request, and only a
 * signed-in person may write that setting (`settings/routes.ts`): the program
 * runs as the daemon's user, outside every agent fence.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { findPwsh } from '../../host/powershell.js';
import { settingBool, settingStr } from '../../settings.js';

/**
 * Scope key of the assistant's session. A client cannot name it (the scopes it
 * may send are `project:` and `agent:`), so a plain shell never passes for it.
 */
export const ASSISTANT_SCOPE = 'assistant';

/** What the app is told: never the path. */
export type AssistantInfo = { name: string; autoOpen: boolean; notice: AssistantNotice | null };

/** What the assistant has to say; a new `id` makes the button blink. */
export type AssistantNotice = { id: string; text: string };

const NOTICE_MAX_BYTES = 4096;
const NOTICE_MAX_CHARS = 200;
const NoticeFile = z.object({ id: z.string(), text: z.string() });
/** Control characters, and the direction overrides that would disguise a text. */
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g;

/** `claude-in-timon.ps1` -> `claude-in-timon.notice.json`, beside the program. */
export function assistantNoticePath(script: string): string {
  return `${script.slice(0, script.length - extname(script).length)}.notice.json`;
}

function clean(value: string): string {
  return Array.from(value.replace(UNPRINTABLE, ' ').trim()).slice(0, NOTICE_MAX_CHARS).join('');
}

/**
 * The assistant's notice, read and never written or run. The program writes the
 * file while the daemon reads it, so anything short of a valid one is simply
 * "nothing to say".
 */
export function readAssistantNotice(script: string): AssistantNotice | null {
  if (!isAbsolute(script)) return null;
  const path = assistantNoticePath(script);
  try {
    // Checked before opening: opening a pipe would block the daemon.
    if (!statSync(path).isFile()) return null;
    const buffer = Buffer.alloc(NOTICE_MAX_BYTES + 1);
    const file = openSync(path, 'r');
    let length: number;
    try {
      length = readSync(file, buffer, 0, buffer.length, 0);
    } finally {
      closeSync(file);
    }
    if (length > NOTICE_MAX_BYTES) return null;
    // Windows PowerShell writes UTF-8 with a byte order mark.
    const parsed = NoticeFile.safeParse(JSON.parse(buffer.toString('utf8', 0, length).replace(/^\uFEFF/, '')));
    if (!parsed.success) return null;
    const id = clean(parsed.data.id);
    const text = clean(parsed.data.text);
    return id && text ? { id, text } : null;
  } catch {
    return null;
  }
}

export function assistantScript(): string {
  return settingStr('TIMON_TERMINAL_ASSISTANT_SCRIPT').trim();
}

export function assistantInfo(): AssistantInfo | null {
  const script = assistantScript();
  if (!script) return null;
  return {
    name: settingStr('TIMON_TERMINAL_ASSISTANT_NAME').trim() || 'Assistant',
    autoOpen: settingBool('TIMON_TERMINAL_ASSISTANT_AUTO_OPEN'),
    notice: readAssistantNotice(script),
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
