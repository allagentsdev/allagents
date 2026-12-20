import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { getHomeDir } from '../constants.js';
import {
  parseRemotePluginSource,
  type RemotePluginSource,
} from '../utils/plugin-path.js';
import { createGit } from './git-client.js';
import { isPluginSpec } from './marketplace.js';
import type { FetchResult } from './plugin.js';
import type { PluginSyncPlan } from './sync.js';

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const schema = z.strictObject({
  version: z.literal(1),
  plugins: z.array(z.strictObject({ source: z.string(), commit: sha })),
});

export type LockedPlugins = (source: string) => FetchResult;

async function readPins(path: string, sources: string[]) {
  let lock: z.infer<typeof schema>;
  try {
    lock = schema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    throw new Error(
      'Missing or invalid .allagents/workspace.lock. Run allagents update --write-lockfile.',
    );
  }
  const pins = new Map(
    lock.plugins.map(({ source, commit }) => [source, commit]),
  );
  if (
    pins.size !== lock.plugins.length ||
    pins.size !== sources.length ||
    sources.some((source) => !pins.has(source))
  ) {
    throw new Error(
      'Plugin pins in .allagents/workspace.lock do not match workspace.yaml. Run allagents update --write-lockfile.',
    );
  }
  return pins;
}

function checkoutRoot(remote: RemotePluginSource) {
  const key = createHash('sha256').update(remote.url).digest('hex');
  return join(getHomeDir(), '.allagents', 'locked-plugins', key);
}

export function lockedCheckoutPath(remote: RemotePluginSource, commit: string) {
  return join(checkoutRoot(remote), sha.parse(commit), basename(remote.cachePath));
}

// Portable MCP launchers can reference the checkout after update exits. Keep
// immutable revisions apart from the mutable branch cache and never reset it.
async function checkout(
  remote: RemotePluginSource,
  pin: string | undefined,
  offline: boolean,
): Promise<FetchResult> {
  const destination = (commit: string) => lockedCheckoutPath(remote, commit);
  const root = checkoutRoot(remote);
  const ref = remote.branch ?? 'HEAD';
  let commit = pin;
  if (!commit || !existsSync(destination(commit))) {
    if (offline)
      throw new Error(`Locked commit ${pin} is unavailable offline.`);
    await mkdir(root, { recursive: true });
    const temp = await mkdtemp(join(root, 'fetch-'));
    try {
      const git = createGit(temp);
      await git.init();
      if (/[:*]/.test(ref)) throw new Error('Expected a single Git ref.');
      await git.raw([
        'fetch',
        '--depth=1',
        '--no-tags',
        '--',
        remote.url,
        pin ?? ref,
      ]);
      commit = sha.parse((await git.revparse(['FETCH_HEAD^{commit}'])).trim());
      if (pin && pin !== commit) throw new Error('Commit mismatch');
      const path = destination(commit);
      if (!existsSync(path)) {
        await git.raw(['checkout', '--detach', commit]);
        await mkdir(join(root, commit), { recursive: true });
        await rename(temp, path);
      }
    } catch {
      throw new Error(
        `Cannot retrieve Git revision ${pin ?? ref} for ${remote.repo}. Check remote access and revision availability.`,
      );
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const cachePath = destination(commit);
  const git = createGit(cachePath);
  if (
    (await git.revparse(['HEAD'])).trim() !== commit ||
    (
      await git.raw([
        'status',
        '--porcelain',
        '--ignored',
        '--untracked-files=all',
      ])
    ).trim()
  ) {
    throw new Error(
      `Locked checkout is modified. Inspect ${cachePath} before retrying.`,
    );
  }
  return {
    success: true,
    action: 'fetched',
    cachePath,
    resolvedSha: commit,
    resolvedRef: ref,
  };
}

export async function prepareWorkspaceLock(
  configDir: string,
  plans: PluginSyncPlan[],
  mode: 'write' | 'frozen',
  offline: boolean,
) {
  const path = join(configDir, 'workspace.lock');
  const sources = [...new Set(plans.map((plan) => plan.source))].sort();
  if (
    !sources.length ||
    plans.some(
      (plan) =>
        plan.nativeClients.length ||
        !plan.clients.length ||
        isPluginSpec(plan.source),
    )
  ) {
    throw new Error(
      'Workspace locking requires direct Git file plugins only. Native and marketplace plugins are unsupported.',
    );
  }
  const pins = mode === 'frozen' ? await readPins(path, sources) : undefined;
  const results = new Map<string, FetchResult>();
  const revisions = new Map<string, FetchResult>();
  for (const source of sources) {
    const remote = parseRemotePluginSource(source);
    if (!remote)
      throw new Error(
        'Workspace locking requires direct Git file plugins only. Local and package sources are unsupported.',
      );
    const pin = pins?.get(source);
    const key = JSON.stringify([remote.url, remote.branch, pin]);
    const result = revisions.get(key) ?? (await checkout(remote, pin, offline));
    revisions.set(key, result);
    results.set(source, result);
  }
  return {
    resolve(source: string) {
      const result = results.get(source);
      if (!result) throw new Error('Missing prepared Git plugin pin.');
      return result;
    },
    async publish() {
      const plugins = sources.map((source) => ({
        source,
        commit: results.get(source)?.resolvedSha,
      }));
      const lock = schema.parse({ version: 1, plugins });
      const temp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(lock, null, 2)}\n`, {
          flag: 'wx',
        });
        await rename(temp, path);
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}
