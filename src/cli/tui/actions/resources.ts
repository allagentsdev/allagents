import * as p from '@clack/prompts';
import { getHomeDir } from '../../../constants.js';
import {
  getProfileRoot,
  resolveProfileRuntimeOptions,
} from '../../../core/profile/plan.js';
import {
  listResources,
  type InventoryResource,
  type ResourceInventoryOptions,
} from '../../../core/resource-inventory.js';
import {
  getUserWorkspaceConfig,
  isUserConfigPath,
} from '../../../core/user-workspace.js';
import { terminalSafe } from '../../terminal-output.js';
import type { TuiCache } from '../cache.js';
import type { TuiContext } from '../context.js';

type ResourceDestination = ResourceInventoryOptions & {
  label: string;
};

async function destinations(
  context: TuiContext,
): Promise<ResourceDestination[]> {
  const project = context.workspacePath ?? process.cwd();
  const home = getHomeDir();
  const choices: ResourceDestination[] = [];
  if (!isUserConfigPath(project)) {
    choices.push({ scope: 'project', root: project, label: 'Project' });
  }
  choices.push({ scope: 'user', root: home, label: 'User' });
  const config = await getUserWorkspaceConfig().catch((error: unknown) => {
    reportError(error);
    return null;
  });
  const profiles = config?.profiles ?? {};
  const runtime = resolveProfileRuntimeOptions({ homeDir: home });
  for (const [name, profile] of Object.entries(profiles).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    choices.push({
      label: `Profile ${terminalSafe(name)}`,
      scope: 'profile',
      root: getProfileRoot(runtime, name),
      clients: profile.clients.map((client) => client.name),
    });
  }
  return choices;
}

function reportError(error: unknown): void {
  p.log.error(
    terminalSafe(error instanceof Error ? error.message : String(error)),
  );
}

async function reinstall(
  destination: ResourceDestination,
  resource: InventoryResource,
  cache?: TuiCache,
): Promise<boolean> {
  const source = await p.text({
    message: `Source for ${terminalSafe(resource.name)} (${destination.label})`,
    ...(resource.source && resource.source === terminalSafe(resource.source)
      ? { initialValue: resource.source }
      : {}),
    placeholder: 'Plugin source or local path',
    validate: (value) => (value?.trim() ? undefined : 'Enter a source'),
  });
  if (p.isCancel(source)) return false;

  const progress = p.spinner();
  progress.start('Preparing reinstall preview');
  try {
    const { previewResourceReinstall, applyResourceReinstall } = await import(
      '../../resource-reinstall.js'
    );
    const preview = await previewResourceReinstall(
      destination.root,
      resource,
      source.trim(),
    );
    progress.stop('Reinstall preview ready');
    const lines = [
      `Source: ${terminalSafe(preview.source)}`,
      `Scope: ${destination.label}`,
      ...preview.destinations.map(
        (path) => `Destination: ${terminalSafe(path)}`,
      ),
      '',
      ...(preview.differences.length
        ? preview.differences.map(terminalSafe)
        : ['Files match the source.']),
    ];
    if (resource.source)
      lines.push('', 'The existing installer keeps its lock entry.');
    p.note(lines.join('\n'), 'Reinstall preview');
    const confirmed = await p.confirm({
      message: `Reinstall ${terminalSafe(resource.name)} with AllAgents?`,
      initialValue: false,
    });
    if (p.isCancel(confirmed) || !confirmed) return false;
    progress.start('Reinstalling skill');
    await applyResourceReinstall(preview);
    progress.stop(`Reinstalled ${terminalSafe(resource.name)} with AllAgents`);
    cache?.invalidate();
    return true;
  } catch (error) {
    progress.stop('Reinstall stopped');
    reportError(error);
    return false;
  }
}

async function showDetail(
  destination: ResourceDestination,
  resource: InventoryResource,
  cache?: TuiCache,
): Promise<void> {
  const canReinstall =
    resource.trackingStatus === 'untracked' &&
    resource.resourceKind === 'skill' &&
    destination.scope !== 'profile';
  const name = terminalSafe(resource.name);
  const lines = [
    `${destination.label} · ${resource.resourceKind} · ${resource.trackingStatus}`,
    `Path: ${terminalSafe(resource.path)}`,
    `Clients: ${resource.clients.join(', ')}`,
  ];
  const paths = new Set(resource.aliases.map((alias) => alias.path));
  paths.delete(resource.path);
  for (const path of paths) lines.push(`Also at: ${terminalSafe(path)}`);
  if (resource.source) lines.push(`Source: ${terminalSafe(resource.source)}`);
  p.note(lines.join('\n'), name);
  while (true) {
    const action = await p.select({
      message: `${name} (${destination.label})`,
      options: [
        ...(canReinstall
          ? [{ value: 'reinstall', label: 'Reinstall with AllAgents' }]
          : []),
        { value: 'back', label: 'Back' },
      ],
    });
    if (p.isCancel(action) || action === 'back') return;
    if (await reinstall(destination, resource, cache)) return;
  }
}

async function browse(
  destination: ResourceDestination,
  cache?: TuiCache,
): Promise<void> {
  while (true) {
    const resources = await listResources(destination);
    const index = await p.select({
      message: resources.length
        ? `${destination.label} resources`
        : `No resources found (${destination.label})`,
      options: [
        ...resources.map((item, index) => ({
          value: index,
          label: `${terminalSafe(item.name)} · ${item.trackingStatus}`,
          hint: `${item.resourceKind} · ${terminalSafe(item.path)}`,
        })),
        { value: -1, label: 'Back' },
      ],
    });
    if (p.isCancel(index) || index === -1) return;
    const resource = resources[index];
    if (resource) await showDetail(destination, resource, cache);
  }
}

export async function runResources(
  context: TuiContext,
  cache?: TuiCache,
): Promise<void> {
  try {
    const choices = await destinations(context);
    while (true) {
      const index = await p.select({
        message: 'Resource scope',
        options: [
          ...choices.map((choice, index) => ({
            value: index,
            label: choice.label,
            hint: terminalSafe(choice.root),
          })),
          { value: -1, label: 'Back' },
        ],
      });
      if (p.isCancel(index) || index === -1) return;
      const destination = choices[index];
      if (destination) {
        try {
          await browse(destination, cache);
        } catch (error) {
          reportError(error);
        }
      }
    }
  } catch (error) {
    reportError(error);
  }
}
