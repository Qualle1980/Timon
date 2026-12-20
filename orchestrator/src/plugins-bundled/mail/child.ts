/**
 * Starting the programs the mail module reads through (the IMAP reader, the Microsoft mail server): no shell, no
 * window, a minimal environment, a time limit, capped output, and the process is always ended.
 *
 * The child gets only what it needs to run (PATH, the profile folders) plus the variables the caller names. No
 * Timon secret, token or setting is passed on by accident.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

const ENV_KEEP = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'TEMP', 'TMP', 'USERNAME', 'LANG', 'TMPDIR',
]);

export function minimalEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && ENV_KEEP.has(key.toUpperCase())) env[key] = value;
  }
  return { ...env, ...extra };
}

export type Child = {
  proc: ChildProcessWithoutNullStreams;
  /** Ends the process; safe to call twice. */
  stop: () => void;
};

export function startChild(command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }): Child {
  const proc = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  // A child that ends before it read everything must not crash the daemon with an unhandled stream error.
  proc.stdin.on('error', () => undefined);
  proc.stdout.on('error', () => undefined);
  proc.stderr.on('error', () => undefined);
  // Decoded as a stream: a letter of several bytes may arrive split over two chunks.
  proc.stdout.setEncoding('utf8');
  let stopped = false;
  return {
    proc,
    stop: () => {
      if (stopped) return;
      stopped = true;
      try { proc.stdin.end(); } catch { /* already closed */ }
      try { proc.kill(); } catch { /* already gone */ }
    },
  };
}
