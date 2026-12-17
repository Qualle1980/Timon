/**
 * The words of a permission card: what the agent asks to use, in the reader's
 * language, by a name a person can read rather than the tool's identifier.
 */
import { humanizeTool } from '@/lib/humanize-tool';
import { formatBytes } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { toolLabel } from '@/lib/tool-label';

export type PermissionRequestText = {
  /** "The agent asks permission to use Timon · Kanban Add". */
  heading: string;
  /** What the call does, when the tool and its input say it: the agent's own
   *  description first, the generic sentence otherwise. */
  intent: string | null;
  /** The identifier, when the readable name hides it: an allow rule and the
   *  logs name the tool by it. */
  rawName: string | null;
  /** The text says everything the input holds: the card leaves the raw JSON out. */
  complete?: boolean;
  /** What the approving button says instead of "Allow", when it does one named thing. */
  allowLabel?: string;
};

function field(input: unknown, key: string): string {
  if (!input || typeof input !== 'object') return '';
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** The argument `humanizeTool` reads for the tools it knows. */
function detailOf(toolName: string, input: unknown): string {
  switch (toolName) {
    case 'Bash': return field(input, 'command');
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'NotebookEdit': return field(input, 'file_path');
    case 'WebFetch': return field(input, 'url');
    default: return '';
  }
}

type PathDeleteItem = {
  path?: unknown; kind?: unknown; files?: unknown; bytes?: unknown; empty?: unknown; name?: unknown; resolvedFrom?: unknown;
};

/** One line of the General's delete card: the full path, what it is, how much, whether it is empty. */
function pathDeleteLine(item: PathDeleteItem): string {
  const path = typeof item.path === 'string' ? item.path : '?';
  const size = formatBytes(typeof item.bytes === 'number' ? item.bytes : 0);
  const files = typeof item.files === 'number' ? item.files : 0;
  let line: string;
  if (item.kind === 'file') {
    line = t('chatSurface.permissionPathDeleteFile', { path, size });
  } else if (item.empty === true) {
    line = t('chatSurface.permissionPathDeleteFolderEmpty', { path });
  } else {
    // The daemon opens no card for a folder it could not count whole, so these figures are exact.
    line = t('chatSurface.permissionPathDeleteFolder', { path, files: t('chatSurface.permissionPathDeleteFiles', { count: files }), size });
  }
  return typeof item.resolvedFrom === 'string'
    ? `${line} ${t('chatSurface.permissionPathDeleteNamed', { name: item.resolvedFrom })}`
    : line;
}

type ProjectDeleteItem = {
  slug?: string; name?: string; agents?: number; path?: string; state?: string; bytes?: number; warnings?: string[];
};

function projectDeleteLine(item: ProjectDeleteItem): string {
  const name = item.name === item.slug ? item.name : `${item.name} (${item.slug})`;
  const path = item.path ?? '';
  const folder = item.state === 'trash'
    ? t('chatSurface.permissionProjectDeleteTrash', { path, size: formatBytes(item.bytes ?? 0) })
    : item.state === 'unavailable' ? t('chatSurface.permissionProjectDeleteUnavailable', { path })
    : item.state === 'missing' ? t('chatSurface.permissionProjectDeleteMissing', { path })
    : item.state === 'none' ? t('chatSurface.permissionProjectDeleteNone')
    : t('chatSurface.permissionProjectDeleteKeep');
  const warnings = Array.isArray(item.warnings) ? item.warnings.flatMap((warning) => {
    switch (warning) {
      case 'dirty': return [t('chatSurface.permissionProjectDeleteDirty')];
      case 'localCommits': return [t('chatSurface.permissionProjectDeleteLocalCommits')];
      case 'dubiousOwnership': return [t('chatSurface.permissionProjectDeleteOwnership')];
      case 'unknown': return [t('chatSurface.permissionProjectDeleteGitUnknown')];
      default: return [];
    }
  }) : [];
  return [`- ${name} · ${t('chatSurface.permissionProjectDeleteAgents', { count: item.agents ?? 0 })} · ${folder}`, ...warnings].join('\n');
}

export function permissionRequestText(toolName: string, input: unknown): PermissionRequestText {
  const label = toolLabel(toolName);
  // The General's merge into a base waits for the person (daemon `general-integrate-approval.ts`):
  // the card says what lands where, in words, not the tool's identifier.
  if (toolName === 'mcp__timon__task_integrate') {
    const merge = t('chatSurface.permissionIntegrate', {
      title: field(input, 'title') || field(input, 'task_id'),
      branch: field(input, 'branch') || '?',
      base: field(input, 'base') || 'main',
    });
    // The yes holds for the commit the reviews judged, and only that one: the card names it.
    const sha = field(input, 'sha');
    const what = sha ? `${merge} ${t('chatSurface.permissionIntegrateCommit', { sha: sha.slice(0, 12) })}` : merge;
    // The General's own words (what lands, the checks it ran, its advice) come first: shown as
    // plain text, they are what the person decides on.
    const summary = field(input, 'summary').slice(0, 1200);
    return {
      heading: t('chatSurface.permissionToUse', { tool: label }),
      intent: summary ? `${summary}\n\n${what}` : what,
      rawName: label !== toolName ? toolName : null,
    };
  }
  // The General's deletion into the trash (daemon `general-path-delete.ts`): every path in full,
  // with what it is and how much, because the person decides on exactly these.
  if (toolName === 'mcp__timon__path_delete') {
    const items = Array.isArray((input as { items?: unknown } | null)?.items) ? (input as { items: PathDeleteItem[] }).items : [];
    const reason = field(input, 'reason').slice(0, 300);
    const lines = items.slice(0, 20).map((item) => `- ${pathDeleteLine(item)}`);
    // Only a list whose every path is shown replaces the raw input.
    const complete = items.length > 0 && items.length <= 20 && items.every((item) => typeof item?.path === 'string');
    return {
      heading: t('chatSurface.permissionPathDelete', { count: items.length }),
      intent: [lines.join('\n'), reason ? t('chatSurface.permissionPathDeleteReason', { reason }) : '', t('chatSurface.permissionPathDeleteNote')]
        .filter(Boolean).join('\n\n'),
      rawName: complete ? null : toolName,
      complete,
      allowLabel: t('chatSurface.permissionPathDeleteAllow'),
    };
  }
  if (toolName === 'mcp__timon__project_delete') {
    const raw = (input as { items?: unknown } | null)?.items;
    const items = Array.isArray(raw) ? (raw as ProjectDeleteItem[]).filter((item) =>
      typeof item?.name === 'string' && typeof item.slug === 'string' && typeof item.agents === 'number') : [];
    const reason = field(input, 'reason').slice(0, 300);
    const complete = Array.isArray(raw) && items.length > 0 && items.length === raw.length;
    return {
      heading: t('chatSurface.permissionProjectDelete', { count: items.length }),
      intent: [
        items.map(projectDeleteLine).join('\n'),
        reason ? t('chatSurface.permissionPathDeleteReason', { reason }) : '',
        t('chatSurface.permissionProjectDeleteNote'),
      ].filter(Boolean).join('\n\n'),
      rawName: complete ? null : toolName,
      complete,
      allowLabel: t('chatSurface.permissionProjectDeleteAllow'),
    };
  }
  // An MCP tool's generic sentence is its server and action again: the
  // heading already says them.
  const intent = toolName.startsWith('mcp__')
    ? null
    : field(input, 'description') || humanizeTool(toolName, detailOf(toolName, input));
  return {
    heading: t('chatSurface.permissionToUse', { tool: label }),
    intent: intent || null,
    rawName: label !== toolName ? toolName : null,
  };
}
