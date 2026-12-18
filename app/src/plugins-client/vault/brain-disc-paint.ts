import type { VaultGraphApi } from '@/vendor/vault-graph/page';

/**
 * The disc's palette (`--g1` .. `--g12`) comes from `page.css`, not from the host. The page reads it
 * once when it mounts and bakes the result into its group colours, legend swatches, logo and
 * heatmap. When the stylesheet has not been applied yet on the first visit after a start or an
 * update, every token reads "" and the whole page stays grey. Waits (bounded) until the token
 * resolves; resolves anyway on timeout so the page is never held back for good.
 */
export async function waitForGraphStyles(
  page: HTMLElement,
  options: {
    read?: (el: HTMLElement) => string;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    stepMs?: number;
  } = {},
): Promise<boolean> {
  const read = options.read ?? ((el: HTMLElement) => getComputedStyle(el).getPropertyValue('--g1').trim());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); }));
  const step = options.stepMs ?? 25;
  for (let waited = 0; waited <= (options.timeoutMs ?? 4000); waited += step) {
    if (read(page)) return true;
    await sleep(step);
  }
  return false;
}

/**
 * Re-reads the theme and repaints. `readTheme` alone only refreshes the page's snapshot of the
 * tokens: the group colours, legend swatches, logo and heatmap were derived from the OLD snapshot
 * and stay that way. `setFolderColors` with the current map rebuilds all of them from the new one,
 * and does not call the host's save callback.
 */
export function repaintGraph(api: VaultGraphApi | null): void {
  if (!api) return;
  try {
    api.readTheme();
    api.setFolderColors?.(api.folderColors ?? {});
    api.renderer?.refresh();
    api.placeLogo?.();
    api.heatBuild?.();
  } catch {
    /* mount not ready yet */
  }
}
