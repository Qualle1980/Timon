/**
 * The Docker window (plan 4.6, App-Test 8): on a laptop, Docker Desktop and its
 * WSL machine take the memory the worker places need, and three workers beside
 * it froze the machine. While Docker Desktop runs, Timon starts one worker at a
 * time and says so on the places board; once Docker stops, every place is free
 * again.
 *
 * Docker is seen in the program list the admission already keeps
 * (`host/top-programs.ts`, one cached `tasklist` every 30 s): nothing more is
 * started to find it. Windows only, where Docker Desktop runs as programs of
 * the session; elsewhere the window never opens.
 */
import { registerAdmissionSource, type AdmissionSignal } from './admission.js';
import type { ProgramRam } from './host/top-programs.js';

/** Program names (lower case, without `.exe`) that mean Docker Desktop is up. */
export const DOCKER_PROGRAMS: ReadonlySet<string> = new Set([
  'docker desktop', 'com.docker.backend', 'com.docker.build', 'dockerd',
]);

/** How many workers may run at once while Docker Desktop is up. */
export const DOCKER_WINDOW_MAX_WORKERS = 1;

/** Whether a program list shows Docker Desktop running. An unknown list (null) is "not seen". */
export function dockerRunning(list: readonly ProgramRam[] | null | undefined): boolean {
  if (!list) return false;
  return list.some((p) => DOCKER_PROGRAMS.has(p.name.trim().toLowerCase()));
}

/** The admission while Docker may run: holds a new start once the window's one worker is taken. */
export function dockerWindowSignal(input: { docker: boolean; running: number; reserved: number }): AdmissionSignal {
  if (!input.docker || input.running + input.reserved < DOCKER_WINDOW_MAX_WORKERS) return { ok: true };
  return {
    ok: false,
    code: 'slot_busy',
    reason: `Docker Desktop is running: Timon starts ${DOCKER_WINDOW_MAX_WORKERS} worker at a time while it runs, so the machine keeps enough memory.`,
    nextStep: 'The next start waits until the running worker ends, or until Docker Desktop is closed.',
  };
}

type DockerWindowDeps = {
  programs: () => readonly ProgramRam[] | null;
  running: () => number;
  reserved: () => number;
  platform?: NodeJS.Platform;
};

let installed: DockerWindowDeps | null = null;

/** Whether the Docker window is open now (for the places board). False where it was never installed. */
export function dockerWindowActive(): boolean {
  if (!installed) return false;
  try {
    return dockerRunning(installed.programs());
  } catch {
    return false;
  }
}

/** Registers the Docker window with the admission (Windows only); returns its removal. */
export function installDockerWindow(deps: DockerWindowDeps): () => void {
  if ((deps.platform ?? process.platform) !== 'win32') return () => {};
  installed = deps;
  const off = registerAdmissionSource('docker-window', () => dockerWindowSignal({
    docker: dockerRunning(deps.programs()),
    running: deps.running(),
    reserved: deps.reserved(),
  }));
  return () => {
    off();
    if (installed === deps) installed = null;
  };
}
