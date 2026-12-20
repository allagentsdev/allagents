import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  CLIENT_TYPES,
  clientIdsForScope,
  type ClientMapping,
} from '../models/client-mapping.js';
import { SyncStateSchema, type SyncState } from '../models/sync-state.js';
import type { ClientType } from '../models/workspace-config.js';
import {
  isRemotePluginSource,
  validatePluginSource,
} from '../utils/plugin-path.js';
import { resolveClientContext } from './client-context.js';
import { localSkillModification } from './foreign-skill-hash.js';
import { getProfileAdapter } from './profile/adapters/registry.js';
import { sha256Fingerprint } from './profile/files.js';
import { loadProfileState } from './profile/state.js';
import { getSyncStatePath } from './sync-state.js';

export type InventoryScope = 'project' | 'user' | 'profile';
export type ResourceKind = 'skill' | 'hook' | 'instruction';

interface SkillHints {
  source?: string;
  commit?: string;
  skillName?: string;
  installMode?: 'copy';
  via?: string;
  locallyModified?: boolean;
}

export interface InventoryResource extends SkillHints {
  resourceKind: ResourceKind;
  trackingStatus: 'tracked' | 'untracked';
  scope: InventoryScope;
  name: string;
  path: string;
  clients: ClientType[];
  aliases: { client: ClientType; path: string }[];
}

export interface ResourceInventoryOptions {
  scope: InventoryScope;
  /** Project directory, home directory, or the named profile directory itself. */
  root: string;
  clients?: readonly ClientType[];
  resourceKind?: ResourceKind;
}

interface Destination {
  client: ClientType;
  root: string;
  mapping: ClientMapping;
  skills: readonly string[];
}

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function optionalFile(path: string): Promise<string | undefined> {
  try {
    if (!(await stat(path)).isFile())
      throw new Error(`Expected a file at ${path}`);
    return await readFile(path, 'utf8');
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

async function inventoryScope(options: ResourceInventoryOptions) {
  const root = resolve(options.root);
  const paths = new Set<string>();
  const destinations: Destination[] = [];
  const settingsFingerprints = new Map<string, string>();
  let managedHooks: SyncState['codexHooks'];
  if (options.scope === 'profile') {
    const loaded = await loadProfileState(root);
    if (loaded.status === 'malformed')
      throw new Error(`Cannot inspect ${loaded.path}: ${loaded.error}`);
    if (loaded.status === 'loaded') {
      for (const entry of loaded.state.resources) {
        if (
          entry.path &&
          (entry.kind === 'file' || entry.kind === 'settings') &&
          entry.ownership === 'managed' &&
          ['installed', 'updated', 'retained'].includes(entry.transition)
        ) {
          const path = resolve(entry.path);
          paths.add(path);
          if (entry.kind === 'settings' && entry.fingerprint) {
            settingsFingerprints.set(path, entry.fingerprint);
          }
        }
      }
    }
    const homeDir = resolve(root, '../../..');
    const profile = basename(root);
    if (root !== join(homeDir, '.allagents', 'profiles', profile)) {
      throw new Error(`Invalid profile root: ${root}`);
    }
    for (const client of options.clients ??
      (loaded.status === 'loaded' ? loaded.state.clients : CLIENT_TYPES)) {
      const context = getProfileAdapter(client)?.resolveContext(profile, {
        homeDir,
        workspaceDirectory: homeDir,
      });
      if (context)
        destinations.push({
          client,
          root: context.root,
          mapping: context.fileMapping,
          skills: [resolve(context.root, context.fileMapping.skillsPath)],
        });
    }
  } else {
    const statePath = getSyncStatePath(root);
    const raw = await optionalFile(statePath);
    if (raw !== undefined) {
      let state: SyncState;
      try {
        state = SyncStateSchema.parse(JSON.parse(raw));
      } catch {
        throw new Error(
          `Cannot inspect resources because ownership state is unreadable: ${statePath}`,
        );
      }
      for (const values of Object.values(state.files)) {
        for (const value of values) paths.add(resolve(root, value));
      }
      managedHooks = state.codexHooks;
    }
    for (const client of options.clients ?? clientIdsForScope(options.scope)) {
      const context = resolveClientContext(
        client,
        options.scope,
        options.scope === 'project'
          ? { cwd: root, repoRoot: root }
          : { homeDir: root },
      );
      destinations.push({
        client,
        root,
        mapping: context.mapping,
        skills: context.skillDiscoveryRoots,
      });
    }
  }
  return { paths, destinations, managedHooks, settingsFingerprints };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Keep normalized provider IDs from turning into unrelated GitHub shorthand. */
function lockSource(entry: Record<string, unknown>): string | undefined {
  if (
    entry.sourceType !== undefined &&
    (typeof entry.sourceType !== 'string' ||
      !['git', 'github', 'gitlab', 'local'].includes(entry.sourceType))
  )
    return;
  const source = entry.sourceUrl ?? entry.source;
  if (
    typeof source !== 'string' ||
    /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(source) ||
    source.includes('?')
  )
    return;
  const metadata = new URLSearchParams();
  if (isRemotePluginSource(source)) {
    if (typeof entry.ref === 'string' && entry.ref)
      metadata.set('ref', entry.ref);
    if (
      typeof entry.skillPath === 'string' &&
      entry.skillPath.endsWith('/SKILL.md')
    ) {
      metadata.set('subdir', dirname(entry.skillPath));
    }
  }
  const hint = metadata.size ? `${source}#${metadata}` : source;
  return validatePluginSource(hint).valid ? hint : undefined;
}

/** A foreign lock is a hint for its canonical installation only. */
async function sourceHints(scope: InventoryScope, root: string) {
  const hints = new Map<string, () => Promise<SkillHints>>();
  if (scope === 'profile') return hints;
  const path =
    scope === 'project'
      ? join(root, 'skills-lock.json')
      : join(
          process.env.XDG_STATE_HOME
            ? join(process.env.XDG_STATE_HOME, 'skills')
            : join(root, '.agents'),
          '.skill-lock.json',
        );
  try {
    const raw = await optionalFile(path);
    if (!raw) return hints;
    const lock: unknown = JSON.parse(raw);
    if (!isObject(lock) || !isObject(lock.skills)) return hints;
    const canonicalRoot = join(root, '.agents/skills');
    const projectV2 = scope === 'project' && lock.version === 2;
    const global =
      scope === 'user' && (lock.version === 2 || lock.version === 3);
    for (const [name, entry] of Object.entries(lock.skills)) {
      if (
        !name ||
        /[\\/\p{Cc}]/u.test(name) ||
        basename(name) !== name ||
        name === '.' ||
        name === '..' ||
        !isObject(entry)
      )
        continue;
      const source = lockSource(entry);
      if (!source) continue;
      const metadata: SkillHints = { source };
      if (projectV2 || global) {
        if (
          typeof entry.commit === 'string' &&
          /^[a-f0-9]{40}$/i.test(entry.commit)
        )
          metadata.commit = entry.commit;
        if (
          typeof entry.skillName === 'string' &&
          /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u.test(entry.skillName)
        )
          metadata.skillName = entry.skillName;
        if (entry.installMode === 'copy') metadata.installMode = 'copy';
        if (
          projectV2 &&
          typeof entry.via === 'string' &&
          /^(?:\.|(?:@[\w.-]+\/)?[\w-][\w.-]*)$/.test(entry.via)
        )
          metadata.via = entry.via;
      }
      // Match the real path used to group aliases, including linked skill roots.
      const canonical = await realpath(join(canonicalRoot, name)).catch(() => undefined);
      if (!canonical) continue;
      hints.set(canonical, async () => {
        if (projectV2) {
          const modified = await localSkillModification(
            canonical,
            entry.computedHash,
            entry.computedHashScope,
          );
          if (modified !== undefined)
            return { ...metadata, locallyModified: modified };
        }
        return metadata;
      });
    }
  } catch {
    // Missing or malformed third-party metadata cannot establish ownership.
  }
  return hints;
}

async function directoryEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (absent(error)) return [];
    throw error;
  }
}

async function regularFile(path: string) {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if (absent(error) || (error as NodeJS.ErrnoException).code === 'ELOOP')
      return false;
    throw error;
  }
}

interface Found {
  path: string;
  resourceKind: ResourceKind;
  /** Location of a hook group inside a shared settings file. */
  group?: string;
  managedGroup?: boolean;
}

async function hookGroups(
  path: string,
  managed?: SyncState['codexHooks'],
  settingsFingerprint?: string,
): Promise<Found[]> {
  const raw = await optionalFile(path);
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `Cannot inspect hook declarations in ${path}: invalid JSON`,
    );
  }
  if (!isObject(parsed) || !isObject(parsed.hooks)) return [];
  const settingsMatch =
    settingsFingerprint !== undefined &&
    settingsFingerprint === sha256Fingerprint(raw);
  const found: Found[] = [];
  for (const [event, groups] of Object.entries(parsed.hooks)) {
    if (!Array.isArray(groups)) continue;
    // Match the sync engine's subtraction semantics, consuming each recorded group once.
    const owned = (managed?.hooks[event] ?? []).map((group) =>
      JSON.stringify(group),
    );
    groups.forEach((group, index) => {
      const match = owned.indexOf(JSON.stringify(group));
      if (match >= 0) owned.splice(match, 1);
      found.push({
        path,
        resourceKind: 'hook',
        group: `${event}[${index}]`,
        managedGroup: settingsMatch || match >= 0,
      });
    });
  }
  return found;
}

async function discoverSkills(
  skills: readonly string[],
  discoveredSkills: Map<string, Found[]>,
) {
  const found: Found[] = [];
  for (const dir of skills) {
    let children = discoveredSkills.get(dir);
    if (!children) {
      children = [];
      for (const entry of await directoryEntries(dir)) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const path = join(dir, entry.name);
        if (await regularFile(join(path, 'SKILL.md'))) {
          children.push({ path, resourceKind: 'skill' });
        }
      }
      discoveredSkills.set(dir, children);
    }
    found.push(...children);
  }
  return found;
}

async function discoverInstructions(
  { client, root, mapping }: Destination,
  scope: InventoryScope,
) {
  const found: Found[] = [];
  for (const file of [
    mapping.agentFile,
    mapping.agentFileFallback,
    scope === 'user' && client === 'claude' && '.claude/CLAUDE.md',
    scope === 'user' && client === 'codex' && '.codex/AGENTS.md',
    mapping.githubPath && join(mapping.githubPath, 'copilot-instructions.md'),
  ]) {
    if (file && (await regularFile(resolve(root, file))))
      found.push({ path: resolve(root, file), resourceKind: 'instruction' });
  }
  if (mapping.githubPath) {
    const pending = [resolve(root, mapping.githubPath, 'instructions')];
    for (const dir of pending) {
      for (const entry of await directoryEntries(dir)) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) pending.push(path);
        else if (
          entry.name.endsWith('.instructions.md') &&
          (await regularFile(path))
        ) {
          found.push({ path, resourceKind: 'instruction' });
        }
      }
    }
  }
  return found;
}

async function discoverHooks(
  { client, root, mapping }: Destination,
  scope: InventoryScope,
  managedHooks: SyncState['codexHooks'],
  settingsFingerprints: ReadonlyMap<string, string>,
) {
  const found: Found[] = [];
  if (mapping.hooksPath) {
    const dir = resolve(root, mapping.hooksPath);
    for (const entry of await directoryEntries(dir)) {
      const path = join(dir, entry.name);
      if (client === 'copilot' && !entry.name.endsWith('.json')) continue;
      if (await regularFile(path)) found.push({ path, resourceKind: 'hook' });
    }
  }
  if (client === 'codex') {
    const path = join(
      root,
      scope === 'profile' ? 'hooks.json' : '.codex/hooks.json',
    );
    found.push(
      ...(await hookGroups(
        path,
        scope === 'project' ? managedHooks : undefined,
      )),
    );
  }
  if (client === 'claude') {
    const dir = scope === 'profile' ? root : join(root, '.claude');
    for (const file of ['settings.json', 'settings.local.json']) {
      const path = join(dir, file);
      found.push(
        ...(await hookGroups(path, undefined, settingsFingerprints.get(path))),
      );
    }
  }

  return found;
}

export async function listResources(
  options: ResourceInventoryOptions,
): Promise<InventoryResource[]> {
  const { paths, destinations, managedHooks, settingsFingerprints } =
    await inventoryScope(options);
  const include = (kind: ResourceKind) =>
    options.resourceKind === undefined || options.resourceKind === kind;
  const hints = include('skill')
    ? await sourceHints(options.scope, resolve(options.root))
    : undefined;
  const result = new Map<string, InventoryResource>();
  const discoveredSkills = new Map<string, Found[]>();
  const canonicalPaths = new Map<string, string>();

  for (const destination of destinations) {
    const { client } = destination;
    const found: Found[] = [];
    if (include('skill'))
      found.push(
        ...(await discoverSkills(destination.skills, discoveredSkills)),
      );
    if (include('instruction'))
      found.push(...(await discoverInstructions(destination, options.scope)));
    if (include('hook'))
      found.push(
        ...(await discoverHooks(
          destination,
          options.scope,
          managedHooks,
          settingsFingerprints,
        )),
      );
    for (const { path, resourceKind, group, managedGroup } of found) {
      const canonical = canonicalPaths.get(path) ?? (await realpath(path));
      canonicalPaths.set(path, canonical);
      const id = JSON.stringify([resourceKind, canonical, group]);
      // A shared settings path can contain hooks from several owners.
      const tracked =
        managedGroup ??
        (paths.has(path) ||
          paths.has(canonical) ||
          (resourceKind === 'skill' &&
            (paths.has(join(path, 'SKILL.md')) ||
              paths.has(join(canonical, 'SKILL.md')))));
      const existing = result.get(id);
      if (existing) {
        if (
          !existing.aliases.some(
            (alias) => alias.path === path && alias.client === client,
          )
        ) {
          existing.aliases.push({ client, path });
        }
        if (!existing.clients.includes(client)) existing.clients.push(client);
        if (tracked) existing.trackingStatus = 'tracked';
      } else {
        const hintsForSkill =
          resourceKind === 'skill' ? hints?.get(canonical) : undefined;
        result.set(id, {
          resourceKind,
          scope: options.scope,
          name: group ?? basename(path),
          path,
          aliases: [{ client, path }],
          clients: [client],
          trackingStatus: tracked ? 'tracked' : 'untracked',
          ...(await hintsForSkill?.()),
        });
      }
    }
  }
  return Array.from(result.values()).sort(
    (a, b) =>
      a.resourceKind.localeCompare(b.resourceKind) ||
      a.name.localeCompare(b.name) ||
      a.path.localeCompare(b.path),
  );
}
