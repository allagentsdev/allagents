import * as p from '@clack/prompts';
import type { InventoryResource } from '../../../core/resource-inventory.js';
import { terminalSafe } from '../../terminal-output.js';
import type { TuiCache } from '../cache.js';

function reportError(error: unknown): void {
  p.log.error(
    terminalSafe(error instanceof Error ? error.message : String(error)),
  );
}

async function reinstall(
  root: string,
  resource: InventoryResource,
  cache?: TuiCache,
): Promise<boolean> {
  const scopeLabel = resource.scope === 'project' ? 'Project' : 'User';
  const source = await p.text({
    message: `Repository or local path for ${terminalSafe(resource.name)} (${scopeLabel})`,
    ...(resource.source && resource.source === terminalSafe(resource.source)
      ? { initialValue: resource.source }
      : {}),
    placeholder: 'owner/repo, Git URL, or ./local-folder',
    validate: (value) => (value?.trim() ? undefined : 'Enter owner/repo, a Git URL, or a local path'),
  });
  if (p.isCancel(source)) return false;

  const progress = p.spinner();
  progress.start('Preparing reinstall preview');
  try {
    const { previewResourceReinstall, applyResourceReinstall } = await import(
      '../../resource-reinstall.js'
    );
    const preview = await previewResourceReinstall(
      root,
      resource,
      source.trim(),
    );
    progress.stop('Reinstall preview ready');
    const lines = [
      `Source: ${terminalSafe(preview.source)}`,
      `Scope: ${scopeLabel}`,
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
      message: `Reinstall ${terminalSafe(resource.name)}?`,
      initialValue: false,
    });
    if (p.isCancel(confirmed) || !confirmed) return false;
    progress.start('Reinstalling skill');
    await applyResourceReinstall(preview);
    progress.stop(`Reinstalled ${terminalSafe(resource.name)}`);
    cache?.invalidate();
    return true;
  } catch (error) {
    progress.stop('Reinstall stopped');
    reportError(error);
    return false;
  }
}

export async function inspectUntrackedSkill(
  root: string,
  resource: InventoryResource,
  cache?: TuiCache,
): Promise<boolean> {
  const scopeLabel = resource.scope === 'project' ? 'Project' : 'User';
  const name = terminalSafe(resource.name);
  const lines = [
    `${scopeLabel} · ${resource.resourceKind} · ${resource.trackingStatus}`,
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
      message: `${name} (${scopeLabel})`,
      options: [
        { value: 'reinstall', label: 'Reinstall' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (p.isCancel(action) || action === 'back') return false;
    if (await reinstall(root, resource, cache)) return true;
  }
}
