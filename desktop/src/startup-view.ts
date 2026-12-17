import { request } from 'node:http';
import { RELOAD_BUDGET_MS, RELOAD_DELAY_MS } from './window-load.js';
import { waitingUrl, type WaitingStep } from './waiting-page.js';
import { sameStep, type BootStep } from './boot-progress.js';

/** The slice of BrowserWindow the view drives. */
export interface ViewTarget {
  isDestroyed(): boolean;
  loadURL(url: string): Promise<unknown>;
}

/** True once anything answers HTTP on `url`: the port is bound, the page itself is the app's business. */
export function probeUi(url: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const req = request(url, { method: 'HEAD', agent: false, timeout: timeoutMs }, (res) => { res.resume(); resolve(true); });
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
      req.end();
    } catch { resolve(false); }
  });
}

export type ViewState = WaitingStep | 'ready';

export type ViewDeps = {
  /**
   * Read at each paint, not once: the end of a first setup shows its page
   * after the onboarding, where the language and the mode may have changed.
   */
  locale: () => string;
  scheme: () => 'light' | 'dark';
  /** No configuration yet: the waiting page takes the onboarding's look (`waitingPage`). */
  firstRun?: boolean;
  probe: (url: string) => Promise<boolean>;
  /**
   * True once the daemon says the first view can load its project and conversation and
   * the start's background work has ended (`startIsOver`). Absent on an older daemon: treated as ready once
   * the interface answers, so a browser-less or foreign probe still progresses.
   */
  workspaceReady?: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** The interface never answered within the budget. */
  onGiveUp: () => void;
  /** The step the daemon's boot has reached, null when unknown: shown while the service starts. */
  progress?: () => BootStep | null;
};

/** How often the waiting page looks at the boot's step. */
export const PROGRESS_POLL_MS = 1000;

/**
 * How long the "opening anyway" line stays on screen before the interface
 * loads, so the person can read it.
 */
export const STILL_LOADING_DWELL_MS = 4_000;

/**
 * How long the workspace step may wait after the interface answers before the
 * window opens anyway and says what is still loading. Never a trap. It covers the
 * vault's warm-up on a slow disk, right after the computer was switched on.
 */
export const WORKSPACE_BUDGET_MS = 180_000;

/**
 * What the window shows while Timon boots. The window used to open straight on
 * the interface address: Next binds its port after the daemon answers, so the
 * first load was refused and the window sat on its background colour. Here it
 * shows a local page with the step in progress and only navigates once the
 * interface answers and the first view's project and conversation can load.
 */
export class StartupView {
  state: ViewState = 'service';
  private run = 0;
  private since: number | null = null;
  /** Set by `restart`: the waiting page says Timon restarts, and the interface reopens on this route. */
  private restarting: { route: string | null } | null = null;
  private shownProgress: BootStep | null = null;
  /** Last paint said the app opens while something is still loading. */
  private openedEarly = false;

  constructor(private target: ViewTarget, private url: string, private deps: ViewDeps) {}

  /** Milliseconds spent waiting for the interface, for the reload budget. */
  elapsedMs(): number { return this.since === null ? 0 : this.deps.now() - this.since; }

  /** A service or interface start is still to come, or gave up: the caller may resume. */
  needsUi(): boolean { return this.state === 'service' || this.state === 'failed'; }

  private show(step: WaitingStep, opts: { stillLoading?: boolean; recovering?: boolean } = {}): void {
    this.state = step;
    if (this.target.isDestroyed()) return;
    const progress = step === 'service' || step === 'workspace' ? this.shownProgress : null;
    void this.target.loadURL(waitingUrl(
      this.deps.locale(),
      this.deps.scheme(),
      step,
      this.restarting !== null,
      this.deps.firstRun === true,
      progress,
      opts.stillLoading === true,
      opts.recovering === true,
    )).catch(() => { /* superseded navigation */ });
  }

  /** First paint: the service is being started. */
  start(): void {
    const run = ++this.run;
    this.openedEarly = false;
    this.shownProgress = this.readProgress();
    this.show('service');
    void this.followProgress(run);
  }

  /**
   * A second window, or a return to a TIMON that already answers: skip the
   * workspace gate. If the interface is not up yet, show a short recovering
   * page and open once it answers — never a blank window.
   */
  openImmediate(): void {
    const run = ++this.run;
    this.restarting = null;
    this.openedEarly = false;
    this.since = this.deps.now();
    if (this.target.isDestroyed()) return;
    void this.recoverImmediate(run);
  }

  /** Probe the interface; paint a recovering page while it is silent. */
  private async recoverImmediate(run: number): Promise<void> {
    if (await this.deps.probe(this.url)) {
      if (run !== this.run || this.target.isDestroyed()) return;
      this.state = 'ready';
      void this.target.loadURL(this.url).catch(() => { /* did-fail-load reports it */ });
      return;
    }
    this.show('interface', { recovering: true });
    while (run === this.run && !this.target.isDestroyed()) {
      if (this.elapsedMs() >= RELOAD_BUDGET_MS) return this.giveUp();
      if (await this.deps.probe(this.url)) {
        if (run !== this.run || this.target.isDestroyed()) return;
        this.state = 'ready';
        void this.target.loadURL(this.url).catch(() => { /* did-fail-load reports it */ });
        return;
      }
      await this.deps.sleep(RELOAD_DELAY_MS / 2);
    }
  }

  private readProgress(): BootStep | null {
    try { return this.deps.progress?.() ?? null; } catch { return null; }
  }

  /** Repaints the waiting page when the boot moves on, for as long as the service is awaited. */
  private async followProgress(run: number): Promise<void> {
    if (!this.deps.progress) return;
    for (;;) {
      await this.deps.sleep(PROGRESS_POLL_MS);
      if (run !== this.run || (this.state !== 'service' && this.state !== 'workspace') || this.target.isDestroyed()) return;
      const next = this.readProgress();
      if (sameStep(next, this.shownProgress)) continue;
      this.shownProgress = next;
      this.show(this.state === 'workspace' ? 'workspace' : 'service');
    }
  }

  /**
   * The daemon serving the interface is about to be replaced (end of a first
   * setup): back to waiting, before its port closes, and `begin` then opens
   * `route` (a path of the interface) rather than the window's first address.
   */
  restart(route: string | null = null): void {
    this.run++;
    this.restarting = { route };
    this.shownProgress = null;
    this.openedEarly = false;
    this.show('service');
  }

  /** Startup cannot continue: say so instead of spinning. Only while still waiting for the service. */
  fail(): void {
    if (this.state !== 'service' && this.state !== 'workspace') return;
    this.run++;
    this.show('failed');
  }

  /** The service answers: wait for the interface, then the workspace, then load it. */
  async begin(): Promise<void> {
    if (this.state === 'interface' || this.state === 'workspace') return;
    const run = ++this.run;
    this.since = this.deps.now();
    this.openedEarly = false;
    this.show('interface');
    await this.awaitUi(run);
  }

  /** The loaded interface failed after all (port closed again): go back to waiting, same budget. */
  async retry(): Promise<void> {
    if (this.state !== 'ready') return;
    if (this.elapsedMs() >= RELOAD_BUDGET_MS) return this.giveUp();
    const run = ++this.run;
    this.show('interface');
    await this.awaitUi(run);
  }

  private async awaitUi(run: number): Promise<void> {
    while (run === this.run && !this.target.isDestroyed()) {
      if (this.elapsedMs() >= RELOAD_BUDGET_MS) return this.giveUp();
      if (await this.deps.probe(this.url)) {
        if (run !== this.run || this.target.isDestroyed()) return;
        return this.awaitWorkspace(run);
      }
      await this.deps.sleep(RELOAD_DELAY_MS / 2);
    }
  }

  /**
   * The interface answers: keep the waiting page until the daemon says the
   * first view can load its project and conversation, or the budget runs out.
   */
  private async awaitWorkspace(run: number): Promise<void> {
    this.shownProgress = this.readProgress() ?? { phase: 'workspace' };
    this.show('workspace');
    void this.followProgress(run);
    const started = this.deps.now();
    const probe = this.deps.workspaceReady;
    if (!probe) return this.openApp(run, false);
    while (run === this.run && !this.target.isDestroyed()) {
      if (await probe()) return this.openApp(run, false);
      if (this.deps.now() - started >= WORKSPACE_BUDGET_MS) {
        this.openedEarly = true;
        this.show('workspace', { stillLoading: true });
        await this.deps.sleep(STILL_LOADING_DWELL_MS);
        return this.openApp(run, true);
      }
      await this.deps.sleep(RELOAD_DELAY_MS / 2);
    }
  }

  private openApp(run: number, early: boolean): void {
    if (run !== this.run || this.target.isDestroyed()) return;
    this.state = 'ready';
    this.openedEarly = early;
    const route = this.restarting?.route;
    this.restarting = null;
    void this.target.loadURL(route ? new URL(route, this.url).href : this.url).catch(() => { /* did-fail-load reports it */ });
  }

  /** Budget spent: leave the interface alone and say so, once (`failed` is not `ready`, so retry() ignores further failures). */
  private giveUp(): void {
    this.run++;
    this.show('failed');
    this.deps.onGiveUp();
  }
}
