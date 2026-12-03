import { createHash } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { WORKSPACE_CONFIG_PATH } from '../constants.js';
import {
  assertSafeDestination,
  pathIsWithin,
  resolveClientContexts,
} from '../core/client-context.js';
import { configGitignoreContent } from '../core/config-gitignore.js';
import { cloneTo } from '../core/git.js';
import { fetchPlugin } from '../core/plugin.js';
import { resolvePluginComponents } from '../core/plugin-components.js';
import {
  listResources,
  type InventoryResource,
} from '../core/resource-inventory.js';
import {
  discoverSkillEntries,
  getAllSkillsFromPlugins,
} from '../core/skills.js';
import { getSyncStatePath } from '../core/sync-state.js';
import { collectSyncedPaths, deduplicateClientsByPath } from '../core/sync.js';
import { copySkills } from '../core/transform.js';
import { SyncStateSchema } from '../models/sync-state.js';
import {
  getEffectivePluginSource,
  getPluginClients,
  getClientTypes,
  getPluginClientEntries,
  type PluginEntry,
  type WorkspaceConfig,
} from '../models/workspace-config.js';
import { assertPluginSourceNoCredentials } from '../utils/git-source.js';
import {
  parseRemotePluginSource,
  resolveRemotePluginPath,
} from '../utils/plugin-path.js';
import {
  validateProjectWorkspaceConfig,
  validateUserWorkspaceConfig,
} from '../utils/workspace-parser.js';
import { serializeWorkspaceConfig } from '../utils/workspace-writer.js';
import { withWorkspaceConfigMutation } from '../utils/workspace-config-lock.js';
import { loadYaml } from '../utils/yaml.js';

async function readOptional(path: string) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function describeDirectory(root: string) {
  const entries = new Map<string, string>();
  async function visit(directory: string) {
    for (const entry of (
      await readdir(directory, { withFileTypes: true })
    ).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      const key = relative(root, path);
      if (entry.isSymbolicLink())
        entries.set(key, 'link ' + (await readlink(path)));
      else if (entry.isDirectory()) {
        entries.set(key, 'directory');
        await visit(path);
      } else if (entry.isFile()) {
        const hash = createHash('sha256')
          .update(await readFile(path))
          .digest('hex');
        entries.set(key, hash + ':' + ((await lstat(path)).mode & 0o777));
      } else throw new Error('Unsupported file in skill: ' + key);
    }
  }
  await visit(root);
  return entries;
}

async function resolveSource(
  root: string,
  source: string,
  name: string,
  scratchCheckout?: string,
) {
  assertPluginSourceNoCredentials(source);
  const remote = parseRemotePluginSource(source);
  let path = resolve(root, source);
  if (remote) {
    if (scratchCheckout) {
      await cloneTo(remote.url, scratchCheckout, remote.branch);
    } else {
      const result = await fetchPlugin(source);
      if (!result.success)
        throw new Error(result.error ?? 'Could not fetch the skill source');
    }
    path = resolveRemotePluginPath(remote, scratchCheckout ?? remote.cachePath);
  }
  path = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new Error('Source path does not exist. Choose another source.');
    throw error;
  });
  const rootSkill = resolvePluginComponents(path, undefined, {
    skillOnly: true,
  });
  const atRoot = rootSkill.skills.length
    ? await discoverSkillEntries(path, rootSkill)
    : [];
  const matches = atRoot.some((skill) => skill.name === name)
    ? atRoot
    : (await discoverSkillEntries(path)).filter((skill) => skill.name === name);
  const skill = matches[0];
  if (matches.length !== 1 || !skill)
    throw new Error(
      'Choose a source containing exactly one skill named ' + name,
    );
  const skillPath = await realpath(skill.skillPath);
  // Persist the selected skill directory so a later ordinary update cannot
  // enable unrelated resources supplied by the containing plugin.
  let declarationSource = skillPath;
  if (remote) {
    declarationSource = source;
    if (skillPath !== path) {
      const metadata = new URLSearchParams();
      if (remote.branch) metadata.set('ref', remote.branch);
      metadata.set(
        'subdir',
        relative(
          await realpath(scratchCheckout ?? remote.cachePath),
          skillPath,
        ).replaceAll('\\', '/'),
      );
      declarationSource = remote.url + '#' + metadata.toString();
    }
  }
  const components = resolvePluginComponents(skillPath, undefined, {
    skillOnly: true,
  });
  return { skillPath, declarationSource, components };
}

async function prepare(
  root: string,
  selected: InventoryResource,
  input: string,
  staging: string,
  previewOnly = false,
) {
  if (
    selected.scope === 'profile' ||
    selected.resourceKind !== 'skill' ||
    selected.trackingStatus !== 'untracked'
  ) {
    throw new Error('Select an untracked project or user skill.');
  }
  const scope = selected.scope;
  const current = (
    await listResources({ scope, root, resourceKind: 'skill' })
  ).find(
    (item) =>
      item.resourceKind === 'skill' &&
      item.aliases.some((alias) => alias.path === selected.path) &&
      item.name === selected.name,
  );
  if (!current || current.trackingStatus !== 'untracked')
    throw new Error('The skill is no longer untracked. Refresh the list.');
  const name = current.name;
  if (
    name === '.' ||
    name === '..' ||
    basename(name) !== name ||
    /[\\/]/.test(name)
  )
    throw new Error('Invalid skill name.');
  const { skillPath, declarationSource, components } = await resolveSource(
    root,
    input,
    name,
    previewOnly ? join(staging, 'source') : undefined,
  );
  const contexts = resolveClientContexts(current.clients, scope, {
    cwd: root,
    ...(scope === 'user' && { homeDir: root }),
  });
  const aliases = new Set(current.aliases.map((alias) => alias.path));
  const targets = [...contexts.values()].filter((context) =>
    aliases.has(resolve(root, context.mapping.skillsPath, name)),
  );
  const destinations = [
    ...new Set(
      targets.map((context) => resolve(root, context.mapping.skillsPath, name)),
    ),
  ].sort();
  if (
    !destinations.length ||
    [...aliases].some((path) => !destinations.includes(path))
  ) {
    throw new Error(
      'This skill is visible through a discovery path that the installer cannot replace.',
    );
  }
  for (const context of targets) {
    const dest = resolve(root, context.mapping.skillsPath, name);
    await assertSafeDestination(context.writeRoot, dest, {
      allowFinalSymlink: true,
    });
    const physical = await realpath(dest);
    if (pathIsWithin(physical, skillPath) || pathIsWithin(skillPath, physical))
      throw new Error('Choose a source separate from the installed skill.');
  }

  const configPath = join(root, WORKSPACE_CONFIG_PATH);
  const statePath = getSyncStatePath(root);
  const ignorePath = join(dirname(statePath), '.gitignore');
  for (const path of [configPath, statePath, ignorePath])
    await assertSafeDestination(root, path);
  const configBefore = await readOptional(configPath);
  const stateBefore = await readOptional(statePath);
  const ignoreBefore = await readOptional(ignorePath);
  const mappings = Object.fromEntries(
    targets.map((target) => [target.client, target.mapping]),
  );
  // A path shared by a dozen agents needs one install declaration. Use the
  // same representative as sync, including Universal for .agents/skills.
  const { representativeClients: clients } = deduplicateClientsByPath(
    targets.map((target) => target.client),
    mappings,
  );
  const config = (
    configBefore === undefined
      ? { version: 2, repositories: [], clients: [...clients], plugins: [] }
      : loadYaml(configBefore)
  ) as WorkspaceConfig;
  const validate =
    scope === 'user'
      ? validateUserWorkspaceConfig
      : validateProjectWorkspaceConfig;
  const parsed = validate(config);
  const existingIndex = parsed.plugins.findIndex(
    (plugin) => getEffectivePluginSource(plugin) === declarationSource,
  );
  const previous = config.plugins?.[existingIndex];
  if (
    (previous !== undefined &&
      (typeof previous === 'string' ||
        !previous.skillOnly ||
        previous.install !== 'file' ||
        previous.exclude?.length ||
        !Array.isArray(previous.skills) ||
        previous.skills.length !== 1 ||
        previous.skills[0] !== name)) ||
    (await getAllSkillsFromPlugins(root, { readOnly: true })).some(
      (skill) =>
        !skill.disabled &&
        skill.name === name &&
        skill.pluginSource !== declarationSource,
    )
  ) {
    throw new Error(
      'An existing plugin already declares this source or skill with different installation settings.',
    );
  }
  const previousClients = previous
    ? (getPluginClients(previous) ?? getClientTypes(parsed.clients))
    : [];
  const declaration: PluginEntry = {
    ...(typeof previous === 'object' ? previous : {}),
    source: declarationSource,
    clients: [
      ...(previous ? (getPluginClientEntries(previous) ?? parsed.clients) : []),
      ...clients.filter((client) => !previousClients.includes(client)),
    ],
    install: 'file',
    hooks: false,
    skillOnly: true,
    skills: [name],
  };
  const plugins = [...(config.plugins ?? [])];
  if (existingIndex < 0) plugins.push(declaration);
  else plugins[existingIndex] = declaration;
  const after = { ...config, plugins };
  validate(after);
  const result = await copySkills(skillPath, staging, 'universal', {
    components,
    skillNameMap: new Map([[name, name]]),
  });
  if (result.length !== 1 || result[0]?.action !== 'copied')
    throw new Error(
      result[0]?.error ?? 'The source does not install the selected skill.',
    );
  const payload = result[0].destination;
  const incoming = await describeDirectory(payload);
  const existing = await describeDirectory(current.path);
  const differences: string[] = [];
  for (const key of [
    ...new Set([...existing.keys(), ...incoming.keys()]),
  ].sort()) {
    if (!incoming.has(key)) differences.push('Remove ' + key);
    else if (!existing.has(key)) differences.push('Add ' + key);
    else if (existing.get(key) !== incoming.get(key))
      differences.push('Replace ' + key);
  }
  const links = await Promise.all(
    destinations.map(async (path) =>
      (await lstat(path)).isSymbolicLink() ? await readlink(path) : null,
    ),
  );
  destinations.forEach((path, i) => {
    if (links[i]) differences.push('Replace link ' + path + ' → ' + links[i]);
  });
  const canonical =
    parsed.syncMode !== 'copy' &&
    targets.find((target) => target.client === 'universal');
  const linkTarget = canonical
    ? resolve(root, canonical.mapping.skillsPath, name)
    : undefined;
  const state = SyncStateSchema.parse(
    stateBefore === undefined ? { version: 1 } : JSON.parse(stateBefore),
  );
  const newPaths = collectSyncedPaths(
    destinations.map((destination) => ({
      source: skillPath,
      destination,
      action: 'copied' as const,
    })),
    root,
    clients,
    mappings,
    undefined,
    contexts,
  );
  for (const client of clients)
    state.files[client] = [
      ...new Set([...(state.files[client] ?? []), ...(newPaths[client] ?? [])]),
    ];
  const files = new Map([
    [
      configPath,
      {
        before: configBefore,
        after: serializeWorkspaceConfig(after, configBefore),
      },
    ],
    [
      statePath,
      {
        before: stateBefore,
        after: JSON.stringify(
          { ...state, lastSync: new Date().toISOString() },
          null,
          2,
        ),
      },
    ],
  ]);
  const ignoreAfter = configGitignoreContent(ignoreBefore ?? '');
  if (ignoreAfter !== ignoreBefore)
    files.set(ignorePath, { before: ignoreBefore, after: ignoreAfter });
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        declaration,
        destinations,
        links,
        [...incoming],
        [...existing],
        configBefore,
        stateBefore,
        ignoreBefore,
      ]),
    )
    .digest('hex');
  return {
    source: declarationSource,
    destinations,
    differences,
    fingerprint,
    payload,
    files,
    linkTarget,
    existing,
    links,
    targets,
  };
}

export interface ReinstallPreview {
  workspacePath: string;
  resource: InventoryResource;
  requestedSource: string;
  source: string;
  destinations: string[];
  differences: string[];
  fingerprint: string;
}

export async function previewResourceReinstall(
  workspacePath: string,
  resource: InventoryResource,
  source: string,
): Promise<ReinstallPreview> {
  const staging = await mkdtemp(join(tmpdir(), 'allagents-reinstall-'));
  try {
    const plan = await prepare(workspacePath, resource, source, staging, true);
    return {
      workspacePath,
      resource,
      requestedSource: source,
      source: plan.source,
      destinations: plan.destinations,
      differences: plan.differences,
      fingerprint: plan.fingerprint,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function applyResourceReinstall(
  preview: ReinstallPreview,
): Promise<void> {
  const { workspacePath: root, resource, requestedSource } = preview;
  const configPath = join(root, WORKSPACE_CONFIG_PATH);
  await assertSafeDestination(root, configPath);
  await mkdir(dirname(configPath), { recursive: true });
  await withWorkspaceConfigMutation(configPath, async () => {
    const staging = await mkdtemp(join(tmpdir(), 'allagents-reinstall-'));
    // Keep each replacement on its destination filesystem. Rename a symlink
    // itself and retain its original target even on rollback.
    const replacements: {
      path: string;
      temporary: string;
      backedUp: boolean;
      installed: boolean;
    }[] = [];
    let committed = false;
    try {
      const plan = await prepare(root, resource, requestedSource, staging);
      if (plan.fingerprint !== preview.fingerprint)
        throw new Error(
          'The skill, source or workspace changed. Review a new preview.',
        );
      for (const path of [...plan.destinations, ...plan.files.keys()]) {
        const temporary = await mkdtemp(
          join(dirname(path), '.allagents-reinstall-'),
        );
        replacements.push({
          path,
          temporary,
          backedUp: false,
          installed: false,
        });
        const next = join(temporary, 'new');
        const file = plan.files.get(path);
        if (file) {
          const existing = await lstat(path).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
            },
          );
          await writeFile(next, file.after, { mode: existing?.mode ?? 0o600 });
        } else if (plan.linkTarget && path !== plan.linkTarget) {
          await symlink(
            process.platform === 'win32'
              ? plan.linkTarget
              : relative(dirname(path), plan.linkTarget),
            next,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        } else
          await cp(plan.payload, next, {
            recursive: true,
            preserveTimestamps: true,
          });
      }
      // Staging large skills can take time. Validate all inputs again before
      // moving the first original, including aliases that no longer coincide.
      for (const context of plan.targets) {
        const path = resolve(root, context.mapping.skillsPath, resource.name);
        await assertSafeDestination(context.writeRoot, path, {
          allowFinalSymlink: true,
        });
      }
      for (const [index, path] of plan.destinations.entries()) {
        const link = (await lstat(path)).isSymbolicLink()
          ? await readlink(path)
          : null;
        if (
          link !== plan.links[index] ||
          !isDeepStrictEqual(await describeDirectory(path), plan.existing)
        ) {
          throw new Error(
            'The skill changed during staging. Review a new preview.',
          );
        }
      }
      for (const [path, file] of plan.files) {
        await assertSafeDestination(root, path);
        if ((await readOptional(path)) !== file.before)
          throw new Error(
            'The workspace changed during staging. Review a new preview.',
          );
      }
      for (const item of replacements) {
        try {
          await rename(item.path, join(item.temporary, 'original'));
          item.backedUp = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          if (plan.destinations.includes(item.path))
            throw new Error(
              'The selected skill disappeared. Review a new preview.',
            );
        }
        await rename(join(item.temporary, 'new'), item.path);
        item.installed = true;
      }
      committed = true;
    } catch (error) {
      for (const item of [...replacements].reverse()) {
        if (item.installed)
          await rename(item.path, join(item.temporary, 'new'));
        if (item.backedUp) {
          await rename(join(item.temporary, 'original'), item.path);
          item.backedUp = false;
        }
      }
      throw error;
    } finally {
      for (const item of replacements) {
        if (item.backedUp && !committed) continue;
        await rm(item.temporary, { recursive: true, force: true });
      }
      await rm(staging, { recursive: true, force: true });
    }
  });
}
