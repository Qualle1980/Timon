/**
 * Read-only measurement of MCP tool-schema tokens per TIMON_MCP_PROFILE.
 *
 * The stdio server (`bin/timon-mcp.mjs`) lists descriptors from
 * `bin/timon-mcp-catalog.mjs`, which merges the inline catalog with every
 * `bin/mcp-tools-*.mjs` module. Each descriptor carries `name`, `description`,
 * `title` and `inputSchema` (camelCase — the field `tools/list` actually sends).
 *
 * Profiles (from `profileToolNames` / `toolOffered` in the catalog, set by
 * `providerMcpPlan` via `TIMON_MCP_PROFILE`):
 *   - `general` — General mission slim list
 *   - `main` — person's conversation with the main agent
 *   - `ordinary` — normal worker / mission (no profile env)
 *
 * Optional servers (browser, computer, user MCP) depend on agent config and
 * spawn flags, so they appear as `resolved: false`.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readdirSync } from 'node:fs';

/** Token estimate rule named in the JSON report. */
export const TOKEN_RULE = 'chars/4' as const;

/** Context window size the share is measured against. */
export const CONTEXT_WINDOW = 200_000;

/** One tool as `tools/list` returns it. */
export type ToolDescriptor = {
  name: string;
  description?: string;
  title?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
};

export type ToolSize = { tool: string; chars: number; tokens: number };

export type ProfileMeasure = {
  name: string;
  resolved: boolean;
  tools: number;
  chars: number;
  tokens: number;
  shareOf200k: number;
  top: Array<{ tool: string; tokens: number }>;
  /** Present when `resolved` is false. */
  reason?: string;
};

export type MeasureReport = {
  rule: typeof TOKEN_RULE;
  profiles: ProfileMeasure[];
};

type CatalogModule = {
  TOOLS: readonly ToolDescriptor[];
  profileToolNames(profile: string | null | undefined): Set<string> | null;
  toolOffered(profileNames: Set<string> | null, name: string): boolean;
};

const BIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const CATALOG_PATH = join(BIN_DIR, 'timon-mcp-catalog.mjs');

/** Characters of one tool's serialized JSON (as advertised). */
export function toolDescriptorChars(tool: ToolDescriptor): number {
  return JSON.stringify(tool).length;
}

/** Tokens for a character count: ceil(chars / 4). */
export function estimateSchemaTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** Per-tool sizes, then totals (sum of per-tool rounded tokens). */
export function measureTools(tools: readonly ToolDescriptor[]): {
  chars: number;
  tokens: number;
  sizes: ToolSize[];
} {
  const sizes: ToolSize[] = tools.map((tool) => {
    const chars = toolDescriptorChars(tool);
    return { tool: tool.name, chars, tokens: estimateSchemaTokens(chars) };
  });
  return {
    chars: sizes.reduce((sum, row) => sum + row.chars, 0),
    tokens: sizes.reduce((sum, row) => sum + row.tokens, 0),
    sizes,
  };
}

/** Largest tools first; ties keep input order. */
export function topTools(sizes: readonly ToolSize[], limit = 10): Array<{ tool: string; tokens: number }> {
  return [...sizes]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, limit)
    .map(({ tool, tokens }) => ({ tool, tokens }));
}

/** Share of the context window (0..1). */
export function shareOfWindow(tokens: number, window = CONTEXT_WINDOW): number {
  return window > 0 ? tokens / window : 0;
}

function unresolved(name: string, reason: string): ProfileMeasure {
  return {
    name,
    resolved: false,
    tools: 0,
    chars: 0,
    tokens: 0,
    shareOf200k: 0,
    top: [],
    reason,
  };
}

function resolvedProfile(
  name: string,
  tools: readonly ToolDescriptor[],
): ProfileMeasure {
  const { chars, tokens, sizes } = measureTools(tools);
  return {
    name,
    resolved: true,
    tools: tools.length,
    chars,
    tokens,
    shareOf200k: shareOfWindow(tokens),
    top: topTools(sizes, 10),
  };
}

/**
 * Static profile specs: name + how to filter catalog tools.
 * `ordinary` is the null profile (no `TIMON_MCP_PROFILE`).
 */
export const STATIC_PROFILES = [
  { name: 'general', profileEnv: 'general' as string | null },
  { name: 'main', profileEnv: 'main' as string | null },
  { name: 'ordinary', profileEnv: null },
] as const;

/** Spawn-dependent servers that are not a TIMON_MCP_PROFILE value. */
export const UNRESOLVED_PROFILES: ReadonlyArray<{ name: string; reason: string }> = [
  {
    name: 'browser',
    reason: 'Attached only when the agent has a browser_profile_id and spawn.noBrowser is false',
  },
  {
    name: 'computer',
    reason: 'Attached only when the agent has computer_use enabled and the mission is not read-only',
  },
  {
    name: 'user-mcp',
    reason: 'Depends on the agent mcp_servers list and the launch seal; not fixed by TIMON_MCP_PROFILE',
  },
];

/** Load the catalog the stdio server uses for `tools/list`. */
export async function loadCatalog(): Promise<CatalogModule> {
  return await import(pathToFileURL(CATALOG_PATH).href) as CatalogModule;
}

/** Tool names exported by every `mcp-tools-*.mjs` module (sanity for the real-bin test). */
export function listMcpToolsModules(): string[] {
  return readdirSync(BIN_DIR)
    .filter((name) => /^mcp-tools-.*\.mjs$/.test(name))
    .sort();
}

/** Filter catalog tools the way `timon-mcp.mjs` builds LISTED. */
export function toolsForProfile(
  catalog: CatalogModule,
  profileEnv: string | null,
): ToolDescriptor[] {
  const names = catalog.profileToolNames(profileEnv);
  return catalog.TOOLS.filter((tool) => catalog.toolOffered(names, tool.name));
}

/**
 * Measure every known profile against the real catalog, plus unresolved
 * optional servers.
 */
export async function measureProfiles(
  catalog?: CatalogModule,
): Promise<MeasureReport> {
  const cat = catalog ?? await loadCatalog();
  const profiles: ProfileMeasure[] = STATIC_PROFILES.map(({ name, profileEnv }) =>
    resolvedProfile(name, toolsForProfile(cat, profileEnv)));
  for (const entry of UNRESOLVED_PROFILES) {
    profiles.push(unresolved(entry.name, entry.reason));
  }
  return { rule: TOKEN_RULE, profiles };
}

/** Build a profile row from fake descriptors (tests). */
export function measureNamedTools(
  name: string,
  tools: readonly ToolDescriptor[],
  resolved = true,
  reason?: string,
): ProfileMeasure {
  if (!resolved) return unresolved(name, reason ?? 'unresolved');
  return resolvedProfile(name, tools);
}

/** Plain-text table for the CLI and the messung report. */
export function formatTable(report: MeasureReport): string {
  const header = [
    'profile'.padEnd(12),
    'resolved'.padEnd(10),
    'tools'.padStart(6),
    'chars'.padStart(8),
    'tokens'.padStart(8),
    'shareOf200k'.padStart(12),
  ].join('  ');
  const lines = [header, '-'.repeat(header.length)];
  for (const p of report.profiles) {
    const share = p.resolved ? `${(p.shareOf200k * 100).toFixed(2)}%` : '—';
    lines.push([
      p.name.padEnd(12),
      String(p.resolved).padEnd(10),
      String(p.tools).padStart(6),
      String(p.chars).padStart(8),
      String(p.tokens).padStart(8),
      share.padStart(12),
    ].join('  '));
    if (!p.resolved && p.reason) {
      lines.push(`  reason: ${p.reason}`);
    }
  }
  lines.push('');
  lines.push(`rule: ${report.rule}`);
  const largest = report.profiles.filter((p) => p.resolved).sort((a, b) => b.tokens - a.tokens)[0];
  if (largest?.top.length) {
    lines.push(`top tools (${largest.name}): ${largest.top.slice(0, 5).map((t) => `${t.tool}=${t.tokens}`).join(', ')}`);
  }
  return lines.join('\n');
}
