/**
 * Whether a process id still exists. Signal 0 does not deliver a signal.
 * EPERM means the process exists under another account: it is alive.
 * Anything else (no such process, a bad id) is not alive.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
