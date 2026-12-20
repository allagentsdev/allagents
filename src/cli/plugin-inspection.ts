import { inspectPluginComponents, type PluginComponentCounts } from '../core/plugin-counts.js';
import { resolvePluginRevision } from '../core/plugin-revision.js';
import { getEffectivePluginSource, type PluginEntry, type WorkspaceConfig } from '../models/workspace-config.js';
import { terminalSafe } from './terminal-output.js';

export interface PluginInspection {
  version?: string;
  revision?: string;
  components?: PluginComponentCounts;
}

/** A missing checkout or invalid component must not hide other declarations. */
export async function inspectFilePlugin(
  entry: PluginEntry,
  config: WorkspaceConfig,
  scope: 'project' | 'user',
  workspacePath: string,
): Promise<{ info: PluginInspection; serverNames: string[] }> {
  const info: PluginInspection = {};
  try {
    const policy = typeof entry === 'string' ? undefined : entry;
    const { root, version, revision, marketplaceEntry, components } = await resolvePluginRevision(
      getEffectivePluginSource(entry), workspacePath, scope, policy,
    );
    if (version) info.version = version;
    if (revision) info.revision = revision;
    if (root && components) {
      const { counts, serverNames } = await inspectPluginComponents(root, entry, marketplaceEntry, config, components);
      info.components = counts;
      return { info, serverNames };
    }
  } catch {
    // Inspection is best effort. A partial count would be misleading.
  }
  return { info, serverNames: [] };
}

export function pluginInspectionLines(info: PluginInspection): string[] {
  const lines: string[] = [];
  if (info.version) lines.push(`Version: ${terminalSafe(info.version)}`);
  if (info.revision) lines.push(`Revision: ${info.revision.slice(0, 8)}`);
  const counts = Object.entries(info.components ?? {}).map(([key, count]) => {
    const label = key === 'mcpServers' ? 'MCP servers' : key;
    return `${count} ${count === 1 ? label.slice(0, -1) : label}`;
  });
  if (counts.length) lines.push(`Includes: ${counts.join(', ')}`);
  return lines;
}
