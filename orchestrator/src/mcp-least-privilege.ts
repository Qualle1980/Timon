import type { McpSource } from './plugins/contract/mcp-servers.js';
import { isInjectedMcpServer, isInjectedMcpStubId } from './injected-mcp.js';

interface DiscoveredEntry { id: string; name?: string; source?: McpSource }

/**
 * The account connectors (discovered from claude, enabled by default on its side)
 * a least-privilege agent must not inherit. Kept: those the agent's config asks
 * for, and the one notes connector the user named, unless the mission reads data
 * nobody vouches for (`readOnly`), which keeps none. Never cut: a server Timon
 * injects itself, whose exclusion would take the agent's own Kanban tools or
 * browser away.
 */
export function externalConnectorsToCut(
  servers: readonly DiscoveredEntry[],
  opts: { wanted: ReadonlySet<string>; kept: string; readOnly: boolean },
): string[] {
  return servers
    .filter((s) => s.source === 'claude_ai' || s.source === 'claude_cli')
    .filter((s) => !opts.wanted.has(s.id))
    .filter((s) => opts.readOnly || !opts.kept || s.id !== opts.kept)
    .filter((s) => !isInjectedMcpServer(s.name || s.id) && !isInjectedMcpStubId(s.id))
    .map((s) => s.id);
}

/**
 * What a mission may keep of the MCP servers around it. A conversion (TODO #469, #471) and a
 * General mission (P13 2.1) keep Timon's own servers only: no agent server, no account
 * connector, not even the named notes connector (it can write). A General also gets no project
 * browser: a page is a write path outside the daemon's closed list. A task cuts the connectors
 * it did not ask for and keeps the notes connector; any other mission is left as configured.
 */
export function missionMcpConfinement(mission: { task: boolean; conversion: boolean; general: boolean }): {
  agentServers: boolean; cutConnectors: boolean; keepVault: boolean; projectBrowser: boolean;
} {
  const confined = mission.conversion || mission.general;
  return {
    agentServers: !confined,
    cutConnectors: mission.task || confined,
    keepVault: !confined,
    projectBrowser: !mission.general,
  };
}
