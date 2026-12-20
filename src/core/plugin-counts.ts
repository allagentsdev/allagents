import { join, resolve } from 'node:path';
import type { MarketplacePluginEntry } from '../models/marketplace-manifest.js';
import type { PluginComponents } from '../models/plugin-components.js';
import {
  getEffectivePluginSource,
  type PluginEntry,
  type WorkspaceConfig,
} from '../models/workspace-config.js';
import {
  getPluginDisplayName,
  parseRemotePluginSource,
} from '../utils/plugin-path.js';
import { collectPluginCopilotHooks } from './copilot-hooks.js';
import { getPluginName } from './plugin.js';
import { resolvePluginComponents } from './plugin-components.js';
import {
  collectComponentFiles,
  collectPluginSkills,
  isExcluded,
} from './transform.js';
import { readPluginMcpConfig } from './vscode-mcp.js';

export type PluginComponentCounts = Partial<
  Record<'skills' | 'agents' | 'commands' | 'hooks' | 'mcpServers', number>
>;

/** Count enabled source definitions once, independent of client copies. */
export async function countPluginComponents(
  root: string,
  plugin: PluginEntry,
  marketplaceEntry?: MarketplacePluginEntry,
  config?: Pick<
    WorkspaceConfig,
    'version' | 'disabledSkills' | 'enabledSkills'
  >,
  resolved?: PluginComponents,
): Promise<PluginComponentCounts> {
  root = resolve(root);
  const source = getEffectivePluginSource(plugin);
  const policy = typeof plugin === 'string' ? undefined : plugin;
  const exclude = policy?.exclude;
  const components =
    resolved ?? resolvePluginComponents(root, marketplaceEntry, policy);
  const github = join(root, '.github');
  const overlays = components.github && !isExcluded(root, github, exclude);
  const legacy = (config?.version ?? 1) < 2;
  const pluginName =
    marketplaceEntry?.name ??
    (parseRemotePluginSource(source)?.type === 'git'
      ? getPluginDisplayName(source)
      : getPluginName(root));
  const skills = await collectPluginSkills(
    root,
    source,
    legacy ? new Set(config?.disabledSkills) : undefined,
    pluginName,
    legacy ? new Set(config?.enabledSkills) : undefined,
    policy?.skills,
    undefined,
    overlays
      ? {
          ...components,
          skills: [...components.skills, join(github, 'skills')],
        }
      : components,
    exclude,
  );

  async function markdown(paths: string[]) {
    const names = new Set<string>();
    for (const path of paths) {
      for (const file of await collectComponentFiles(
        path,
        root,
        exclude,
        false,
      )) {
        if (file.source.endsWith('.md')) names.add(file.source);
      }
    }
    return names.size;
  }
  const agents = await markdown(
    overlays
      ? [...components.agents, join(github, 'agents')]
      : components.agents,
  );
  const commands = await markdown(components.commands);

  const declarations = [...components.hooks];
  if (overlays && policy?.hooks !== false) {
    for (const { source: path } of await collectComponentFiles(
      join(github, 'hooks'),
      root,
      exclude,
      false,
    )) {
      if (
        path.endsWith('.json') &&
        !declarations.some((entry) => entry.path === path)
      ) {
        declarations.push({ path });
      }
    }
  }
  // A malformed overlay must not mask other valid hook declarations.
  let hooks = 0;
  for (const declaration of declarations) {
    const file = await collectPluginCopilotHooks(
      {
        plugin: source,
        resolved: root,
        success: true,
        clients: [],
        nativeClients: [],
        components: { ...components, hooks: [declaration] },
        ...(exclude && { exclude }),
      },
      [],
    );
    if (file) {
      for (const groups of Object.values(file.hooks)) hooks += groups.length;
    }
  }
  const servers = readPluginMcpConfig(root, components, exclude);
  const mcpServers = Object.keys(servers ?? {}).filter(
    (name) => !policy?.mcpServers?.exclude.includes(name),
  ).length;

  return {
    ...(skills.length && { skills: skills.length }),
    ...(agents && { agents }),
    ...(commands && { commands }),
    ...(hooks && { hooks }),
    ...(mcpServers && { mcpServers }),
  };
}
