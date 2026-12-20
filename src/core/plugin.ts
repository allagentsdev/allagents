import { mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  parseRemotePluginSource,
  isRemotePluginSource,
  isGitHubUrl,
  type RemotePluginSource,
  getPluginCachePath,
  parseMarketplaceLocation,
  validatePluginSource,
} from '../utils/plugin-path.js';
import { gitHubCompareUrl } from '../utils/git-source.js';
import { getHomeDir } from '../constants.js';
import {
  checkRepositoryHealth,
  cloneTo,
  createGit,
  gitHubUrl,
  GitCloneError,
  pull,
  resolveRemoteRevision,
  type RemoteRevisionResult,
  type RepositoryHealthResult,
} from './git.js';
import { UpdateContext } from './update-context.js';

/**
 * Information about a cached plugin
 */
export interface CachedPlugin {
  name: string;
  path: string;
  lastModified: Date;
}

/**
 * Result of plugin fetch operation
 */
export interface FetchResult {
  success: boolean;
  action: 'fetched' | 'updated' | 'skipped';
  cachePath: string;
  error?: string;
  /** Duration of the git operation in milliseconds */
  durationMs?: number;
  /** The ref (branch/tag) the fetch resolved against, if known. */
  resolvedRef?: string;
  /** Resolved commit SHA of the cached working tree, if known. */
  resolvedSha?: string;
  /** Internal physical-content fact for update orchestration. */
  changed?: boolean;
}

/**
 * Options for fetchPlugin
 */
export interface PluginFetchProgress {
  cachePath: string;
  source: string;
  ref?: string;
  phase: 'checking' | 'downloading' | 'updating' | 'current' | 'ready' | 'cached' | 'failed';
}

export interface FetchOptions {
  /** Skip fetching from remote and use cached version if available */
  offline?: boolean;
  /** Branch to checkout after fetching (defaults to default branch) */
  branch?: string;
  /** Physical source stages, emitted before remote work and when it settles. */
  onProgress?: (progress: PluginFetchProgress) => void;
}

/**
 * Dependencies for fetchPlugin (for testing)
 */
export interface FetchDeps {
  existsSync?: typeof existsSync;
  mkdir?: typeof mkdir;
  cloneTo?: typeof cloneTo;
  pull?: typeof pull;
  resolveRemoteRevision?: (
    source: string,
    requestedRef?: string,
  ) => Promise<RemoteRevisionResult>;
  checkRepositoryHealth?: (
    repoPath: string,
    expected: { source: string; ref?: string; head: string },
  ) => Promise<RepositoryHealthResult>;
}

export interface PluginUpdateFetchDeps extends FetchDeps {
  resolveHeadSha?: (repoPath: string) => Promise<string | undefined>;
}

/**
 * Resolve the HEAD commit SHA of a local repository. Returns undefined if the
 * directory isn't a git repo (e.g., a marketplace subdirectory that was
 * copied rather than cloned) or rev-parse fails for any other reason.
 */
export async function resolveHeadSha(repoPath: string): Promise<string | undefined> {
  try {
    const sha = await createGit(repoPath).revparse(['HEAD']);
    const trimmed = sha.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

// Deduplicates git operations for the same cache directory within a sync session.
// Both concurrent and sequential callers targeting the same repo reuse the
// result of the first git operation. Call `resetFetchCache()` between sync
// sessions to allow fresh fetches.
const fetchCache = new Map<string, Promise<FetchResult>>();

/**
 * Reset the fetch cache between sync sessions.
 * Call this at the start of a sync to ensure fresh fetches.
 */
export function resetFetchCache(): void {
  fetchCache.clear();
}

function remoteWithBranch(
  remote: RemotePluginSource,
  branch: string,
): RemotePluginSource {
  const cachePath =
    remote.type === 'github'
      ? getPluginCachePath(remote.owner ?? '', remote.repo, branch)
      : (parseRemotePluginSource(
          `${remote.url}#ref=${encodeURIComponent(branch)}`,
        )?.cachePath ?? remote.cachePath);
  return { ...remote, branch, cachePath };
}

/**
 * Seed the fetch cache with a pre-resolved path for a remote source.
 *
 * Call this after marketplace registration/update so that subsequent
 * `fetchPlugin` calls for the same repo skip the redundant git pull.
 *
 * @param url - GitHub URL or owner/repo shorthand
 * @param path - Local path where the repo already exists
 * @param branch - Optional branch override (seeds branch-qualified cache key)
 */
export function seedFetchCache(
  url: string,
  path: string,
  branch?: string,
): void {
  const parsed = parseRemotePluginSource(url);
  if (!parsed) return;

  const cachePath = branch
    ? remoteWithBranch(parsed, branch).cachePath
    : parsed.cachePath;

  // Don't overwrite if already populated (e.g. by a prior fetchPlugin call)
  if (fetchCache.has(cachePath)) return;

  fetchCache.set(
    cachePath,
    Promise.resolve({
      success: true,
      action: 'skipped' as const,
      cachePath: path,
    }),
  );
}

/**
 * Fetch a plugin from a Git remote to local cache.
 *
 * Deduplicates git operations: the first caller for a given cache path
 * performs the git pull/clone; all subsequent callers (concurrent or
 * sequential) reuse the same result within the current sync session.
 *
 * @param url - GitHub URL of the plugin
 * @param options - Fetch options (force update)
 * @param deps - Optional dependencies for testing
 * @returns Result of the fetch operation
 */
export async function fetchPlugin(
  url: string,
  options: FetchOptions = {},
  deps: FetchDeps = {},
): Promise<FetchResult> {
  const { offline = false, branch } = options;

  // Validate plugin source
  const validation = validatePluginSource(url);
  if (!validation.valid) {
    return {
      success: false,
      action: 'skipped',
      cachePath: '',
      ...(validation.error && { error: validation.error }),
    };
  }

  // Resolve clone URL and physical cache identity
  const parsed = parseRemotePluginSource(url);
  if (!parsed) {
    return {
      success: false,
      action: 'skipped',
      cachePath: '',
      error:
        'Invalid GitHub URL format. Expected: https://github.com/owner/repo',
    };
  }

  const remote = branch ? remoteWithBranch(parsed, branch) : parsed;
  const { cachePath } = remote;

  // Return cached result if this repo was already fetched this session
  const cached = fetchCache.get(cachePath);
  if (cached) {
    return cached;
  }

  const promise = doFetchPlugin(remote, offline, deps, options.onProgress);
  fetchCache.set(cachePath, promise);
  return promise;
}

/**
 * Internal: performs the actual git fetch/pull/clone for a plugin.
 */
async function doFetchPlugin(
  remote: RemotePluginSource,
  offline: boolean,
  deps: FetchDeps,
  onProgress?: FetchOptions['onProgress'],
): Promise<FetchResult> {
  const {
    existsSync: existsSyncFn = existsSync,
    mkdir: mkdirFn = mkdir,
    cloneTo: cloneToFn = cloneTo,
    pull: pullFn = pull,
  } = deps;

  const { cachePath, branch, url: repoUrl } = remote;
  const remoteName =
    remote.type === 'github' ? `${remote.owner}/${remote.repo}` : remote.url;
  const progress = (phase: PluginFetchProgress['phase']) => onProgress?.({
    cachePath,
    // Never include transport URLs, authentication data or Git error text.
    source: remote.type === 'github' ? `${remote.owner}/${remote.repo}` : remote.repo,
    ...(branch && { ref: branch }),
    phase,
  });
  // Check if plugin is already cached
  const isCached = existsSyncFn(cachePath);

  if (offline) {
    if (!isCached)
      return {
        success: false,
        action: 'skipped',
        cachePath,
        error: `Offline: plugin is not cached: ${remoteName}`,
      };
    // Offline mode: use cached version without fetching
    const sha = await resolveHeadSha(cachePath);
    return {
      success: true,
      action: 'skipped',
      cachePath,
      ...(branch && { resolvedRef: branch }),
      ...(sha && { resolvedSha: sha }),
    };
  }

  if (isCached) {
    progress('checking');
    const context = new UpdateContext();
    let check: CheckoutUpdateCheck;
    try {
      check = await checkoutUpdateCheck(cachePath, repoUrl, branch, context, deps);
    } finally {
      context.dispose();
    }
    if (check.status === 'up-to-date') {
      progress('current');
      return {
        success: true,
        action: 'updated',
        cachePath,
        ...(branch && { resolvedRef: branch }),
        resolvedSha: check.head,
      };
    }
    // Pull latest changes, but treat failures as non-fatal since the
    // cached version is still usable (e.g. concurrent pulls on the same
    // shallow clone can fail with "not something we can merge").
    try {
      progress('updating');
      const pullStart = performance.now();
      await pullFn(cachePath);
      const pullMs = Math.round(performance.now() - pullStart);
      const sha = await resolveHeadSha(cachePath);
      progress('ready');
      return {
        success: true,
        action: 'updated',
        cachePath,
        durationMs: pullMs,
        ...(branch && { resolvedRef: branch }),
        ...(sha && { resolvedSha: sha }),
      };
    } catch (error) {
      const sha = await resolveHeadSha(cachePath);
      progress('cached');
      return {
        success: true,
        action: 'skipped',
        cachePath,
        ...(remote.type === 'git' && {
          error: `Failed to update cached plugin: ${error instanceof Error ? error.message : String(error)}`,
        }),
        ...(branch && { resolvedRef: branch }),
        ...(sha && { resolvedSha: sha }),
      };
    }
  }

  try {
    // Clone new plugin
    // Ensure parent directory exists
    const parentDir = dirname(cachePath);
    await mkdirFn(parentDir, { recursive: true });

    const cloneStart = performance.now();
    progress('downloading');
    await cloneToFn(repoUrl, cachePath, branch);
    const cloneMs = Math.round(performance.now() - cloneStart);
    const sha = await resolveHeadSha(cachePath);
    progress('ready');

    return {
      success: true,
      action: 'fetched',
      cachePath,
      durationMs: cloneMs,
      ...(branch && { resolvedRef: branch }),
      ...(sha && { resolvedSha: sha }),
    };
  } catch (error) {
    progress('failed');
    if (error instanceof GitCloneError) {
      if (error.isAuthError) {
        return {
          success: false,
          action: 'skipped',
          cachePath,
          error: `Authentication failed for ${remoteName}.\n  Check your SSH keys or git credentials.`,
        };
      }
      if (error.isTimeout) {
        return {
          success: false,
          action: 'skipped',
          cachePath,
          error: `Clone timed out for ${remoteName}.\n  Check your network connection.`,
        };
      }
    }

    return {
      success: false,
      action: 'skipped',
      cachePath,
      error: `Failed to fetch plugin: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Get the cache directory for plugins
 * @returns Path to plugin cache directory
 */
export function getPluginCacheDir(): string {
  return resolve(getHomeDir(), '.allagents', 'plugins', 'marketplaces');
}

/**
 * List all cached plugins
 * @returns Array of cached plugin information
 */
export async function listCachedPlugins(): Promise<CachedPlugin[]> {
  const cacheDir = getPluginCacheDir();

  if (!existsSync(cacheDir)) {
    return [];
  }

  const entries = await readdir(cacheDir, { withFileTypes: true });
  const plugins: CachedPlugin[] = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const pluginPath = join(cacheDir, entry.name);
      const stats = await stat(pluginPath);

      plugins.push({
        name: entry.name,
        path: pluginPath,
        lastModified: stats.mtime,
      });
    }
  }

  // Sort by name
  plugins.sort((a, b) => a.name.localeCompare(b.name));

  return plugins;
}

/**
 * Result of update operation
 */
export interface UpdateResult {
  name: string;
  success: boolean;
  error?: string;
  /** Internal physical-content fact for update orchestration. */
  changed?: boolean;
}

/**
 * Update cached plugins by running git pull
 * @param name - Optional plugin name to update (updates all if not specified)
 * @returns Array of update results
 */
export async function updateCachedPlugins(
  name?: string,
): Promise<UpdateResult[]> {
  const plugins = await listCachedPlugins();
  const results: UpdateResult[] = [];

  // Filter by name if specified
  const toUpdate = name ? plugins.filter((p) => p.name === name) : plugins;

  if (name && toUpdate.length === 0) {
    return [
      {
        name,
        success: false,
        error: `Plugin not found in cache: ${name}`,
      },
    ];
  }

  for (const plugin of toUpdate) {
    try {
      await pull(plugin.path);
      results.push({ name: plugin.name, success: true });
    } catch (error) {
      results.push({
        name: plugin.name,
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }

  return results;
}

/**
 * Get the plugin name from the directory name.
 *
 * Cache directories for ref-specific clones use the form
 * `<owner>-<repo>@<sanitized-ref>`. The ref suffix is part of the on-disk
 * layout for collision avoidance, but the logical plugin name is the
 * base — strip the suffix so callers that key workspace.yaml entries by
 * plugin name (e.g., setPluginSkillsMode) match against the base form.
 *
 * @param pluginPath - Resolved path to the plugin directory
 * @returns The plugin name (directory basename, without any `@ref` suffix)
 */
export function getPluginName(pluginPath: string): string {
  const base = basename(pluginPath);
  const atIdx = base.indexOf('@');
  return atIdx === -1 ? base : base.slice(0, atIdx);
}

/**
 * Result of updating an installed plugin
 */
export interface InstalledPluginUpdateResult {
  plugin: string;
  success: boolean;
  action: 'updated' | 'skipped' | 'failed';
  error?: string;
  /** Internal physical-content fact for update orchestration. */
  changed?: boolean;
}

/**
 * Dependencies for classifying whether a declared plugin can be updated.
 * Shared by the non-mutating check and the applying update.
 */
export interface PluginUpdateCheckDeps extends PluginUpdateFetchDeps {
  /** Report observed revisions and surface failed probes instead of falling back to apply. */
  inspect?: boolean;
  resolveDirectoryPlugin?: (spec: string, marketplacePath: string) => Promise<{ path: string } | null>;
  parsePluginSpec: (
    spec: string,
  ) => {
    plugin: string;
    marketplaceName: string;
    owner?: string;
    repo?: string;
  } | null;
  getMarketplaceRegistration: (
    name: string,
    sourceLocation?: string,
  ) => Promise<{
    key: string;
    registryPath: string;
    entry: { name: string; path: string; source: { type: 'github' | 'git' | 'local'; location: string } };
  } | null>;
  validateMarketplaceAccess: (marketplace: { name: string; path: string; source: { type: 'github' | 'git' | 'local'; location: string } }, registryPath: string, registryKey: string) => string | undefined;
  parseMarketplaceManifest: (path: string) => Promise<{ success: boolean; data?: { plugins: Array<{ name: string; source: string | { url: string } }> } }>;
}

/**
 * Dependencies for updatePlugin (for testing)
 */
export interface UpdatePluginDeps extends PluginUpdateCheckDeps {
  updateMarketplace: (
    name: string,
  ) => Promise<
    Array<{ name: string; success: boolean; error?: string; changed?: boolean }>
  >;
  /** Optional fetch function for testing - defaults to fetchPlugin */
  fetchFn?: (url: string) => Promise<FetchResult>;
  /** Optional dependencies for the context-aware direct update path. */
  updateFetchDeps?: PluginUpdateFetchDeps;
}

/**
 * Non-mutating availability of an update for one declared plugin.
 *
 * - `available`: the declaration has remote work to apply (or cannot be proven
 *   current), so the caller should apply it.
 * - `up-to-date`: the backing checkout matches its remote and is healthy, so
 *   applying would be a no-op.
 * - `not-remote`: the declaration has no remote source to inspect, so it can
 *   never contribute a found update.
 * - `failed`: the declaration cannot be resolved at all.
 */
export type PluginUpdateCheckStatus =
  | 'available'
  | 'up-to-date'
  | 'not-remote'
  | 'failed';

export interface PluginUpdateCheck {
  plugin: string;
  status: PluginUpdateCheckStatus;
  currentSha?: string;
  upstreamSha?: string;
  compareUrl?: string;
  error?: string;
}

type CheckoutUpdateCheck =
  | { status: 'available'; head?: string; upstream?: string; issue?: string }
  | { status: 'up-to-date'; head: string; upstream: string };

type SourceCheck = Omit<PluginUpdateCheck, 'plugin'>;

function sourceCheck(source: string, check: CheckoutUpdateCheck, inspect?: boolean): SourceCheck {
  if (!inspect) return { status: check.status };
  if (check.status === 'available' && check.issue) {
    return { status: 'failed', error: check.issue };
  }
  const currentSha = check.head;
  const upstreamSha = check.upstream;
  if (!currentSha || !upstreamSha) return { status: 'failed', error: 'Checkout not found' };
  const compareUrl = gitHubCompareUrl(source, currentSha, upstreamSha);
  return { status: check.status, currentSha, upstreamSha, ...(compareUrl && { compareUrl }) };
}

/**
 * Classify one checkout without writing to it: a healthy checkout that already
 * matches its advertised remote revision has nothing to apply.
 */
async function checkoutUpdateCheck(
  cachePath: string,
  source: string,
  ref: string | undefined,
  context: UpdateContext | undefined,
  deps: FetchDeps,
): Promise<CheckoutUpdateCheck> {
  if (!context) return { status: 'available' };
  const exists = deps.existsSync ?? existsSync;
  if (!exists(cachePath)) return { status: 'available' };
  const resolveRemote = deps.resolveRemoteRevision ?? resolveRemoteRevision;
  let remote: RemoteRevisionResult;
  try {
    remote = await context.getRemote(source, ref, () =>
      resolveRemote(source, ref),
    );
  } catch {
    return { status: 'available', issue: 'Remote inspection failed' };
  }
  if (remote.status !== 'resolved') return { status: 'available', issue: `Remote revision unavailable (${remote.reason})` };
  const checkHealth = deps.checkRepositoryHealth ?? checkRepositoryHealth;
  const identity = {
    path: cachePath,
    source,
    ...(remote.ref !== undefined && { ref: remote.ref }),
  };
  let health: RepositoryHealthResult;
  try {
    health = await context.getHealth(identity, () =>
      checkHealth(cachePath, {
        source,
        ...(remote.ref !== undefined && { ref: remote.ref }),
        head: remote.commit,
      }),
    );
  } catch {
    return { status: 'available', issue: 'Checkout inspection failed' };
  }
  if (health.status === 'healthy') {
    return { status: 'up-to-date', head: health.head, upstream: remote.commit };
  }
  if (health.reason === 'head-mismatch' && health.head) {
    return { status: 'available', head: health.head, upstream: remote.commit };
  }
  return { status: 'available', issue: `Cannot verify checkout (${health.reason})` };
}

/**
 * Classify a marketplace-backed declaration. A local marketplace has no remote
 * revision to compare, so it stays `available` and the apply step re-syncs it.
 */
async function marketplaceUpdateState(
  marketplace: {
    name: string;
    path: string;
    source: { type: 'github' | 'git' | 'local'; location: string };
  },
  deps: PluginUpdateCheckDeps,
  context: UpdateContext | undefined,
): Promise<SourceCheck> {
  if (marketplace.source.type === 'local') {
    return { status: deps.inspect ? 'not-remote' : 'available' };
  }
  const location =
    marketplace.source.type === 'github'
      ? parseMarketplaceLocation(marketplace.source.location)
      : undefined;
  const source = location ? gitHubUrl(location.owner, location.repo) : marketplace.source.location;
  const check = await checkoutUpdateCheck(
    marketplace.path,
    source,
    location?.branch,
    context,
    deps,
  );
  return sourceCheck(source, check, deps.inspect);
}

async function directUrlUpdateCheck(
  url: string,
  deps: PluginUpdateCheckDeps,
  context: UpdateContext | undefined,
): Promise<Omit<PluginUpdateCheck, 'plugin'>> {
  const validation = validatePluginSource(url);
  if (!validation.valid) {
    return {
      status: 'failed',
      ...(validation.error && { error: validation.error }),
    };
  }
  const remote = parseRemotePluginSource(url);
  if (!remote) {
    return {
      status: 'failed',
      error:
        'Invalid GitHub URL format. Expected: https://github.com/owner/repo',
    };
  }
  const check = await checkoutUpdateCheck(
    remote.cachePath,
    remote.url,
    remote.branch,
    context,
    deps,
  );
  return sourceCheck(remote.url, check, deps.inspect);
}

/**
 * Classify a declared plugin without mutating any checkout, cache, or registry.
 * Callers use this to report discovery and to decide whether to apply.
 */
export async function checkPluginUpdate(
  pluginSpec: string,
  deps: PluginUpdateCheckDeps,
  context?: UpdateContext,
): Promise<PluginUpdateCheck> {
  const parsed = deps.parsePluginSpec(pluginSpec);
  if (!parsed) {
    if (!isRemotePluginSource(pluginSpec)) {
      return { plugin: pluginSpec, status: 'not-remote' };
    }
    return {
      plugin: pluginSpec,
      ...(await directUrlUpdateCheck(pluginSpec, deps, context)),
    };
  }

  const sourceLocation =
    parsed.owner && parsed.repo ? `${parsed.owner}/${parsed.repo}` : undefined;
  const registration = await deps.getMarketplaceRegistration(
    parsed.marketplaceName,
    sourceLocation,
  );
  if (!registration) {
    return {
      plugin: pluginSpec,
      status: 'failed',
      error: `Marketplace not found: ${parsed.marketplaceName}`,
    };
  }
  const marketplace = registration.entry;
  const accessError = deps.validateMarketplaceAccess(
    marketplace,
    registration.registryPath,
    registration.key,
  );
  if (accessError) {
    return { plugin: pluginSpec, status: 'failed', error: accessError };
  }

  // Without a readable manifest the apply step owns resolution, so treat the
  // declaration as work to do rather than claiming it is current.
  const manifest = await deps.parseMarketplaceManifest(marketplace.path);
  const pluginEntry = manifest.success
    ? manifest.data?.plugins.find(
        (candidate) => candidate.name === parsed.plugin,
      )
    : undefined;
  if (!pluginEntry) {
    if (!deps.inspect) return { plugin: pluginSpec, status: 'available' };
    if (!await deps.resolveDirectoryPlugin?.(pluginSpec, marketplace.path)) {
      return { plugin: pluginSpec, status: 'failed', error: 'Marketplace entry is missing or unreadable' };
    }
  }

  if (!pluginEntry || typeof pluginEntry.source === 'string') {
    return {
      plugin: pluginSpec,
      ...(await marketplaceUpdateState(marketplace, deps, context)),
    };
  }

  const external = await directUrlUpdateCheck(
    pluginEntry.source.url,
    deps,
    context,
  );
  if (external.status === 'failed') {
    return { plugin: pluginSpec, ...external };
  }
  if (marketplace.source.type === 'github') {
    const catalog = await marketplaceUpdateState(marketplace, deps, context);
    if (catalog.status === 'failed' || (catalog.status === 'available' && external.status !== 'available')) {
      return { plugin: pluginSpec, ...catalog };
    }
  }
  return { plugin: pluginSpec, ...external };
}

interface PluginApplyFact {
  success: boolean;
  changed: boolean;
  preCommit?: string;
  postCommit?: string;
  durationMs?: number;
  error?: unknown;
}

// Shorthand now participates in explicit updates. Preserve legacy URL cache fallback.
export function isGitHubShorthand(source: string): boolean {
  return !source.includes('://') && isGitHubUrl(source.split('#')[0] ?? source);
}

async function fetchPluginForUpdate(
  url: string,
  dependencies: PluginUpdateFetchDeps,
  context: UpdateContext,
): Promise<FetchResult> {
  const validation = validatePluginSource(url);
  if (!validation.valid) {
    return {
      success: false,
      action: 'skipped',
      cachePath: '',
      changed: false,
      ...(validation.error && { error: validation.error }),
    };
  }

  const parsed = parseRemotePluginSource(url);
  if (!parsed) {
    return {
      success: false,
      action: 'skipped',
      cachePath: '',
      changed: false,
      error:
        'Invalid GitHub URL format. Expected: https://github.com/owner/repo',
    };
  }

  const strict = isGitHubShorthand(url);
  const { cachePath, branch, url: source } = parsed;
  const remoteName =
    parsed.type === 'github' ? `${parsed.owner}/${parsed.repo}` : source;
  const existsSyncFn = dependencies.existsSync ?? existsSync;
  const pullFn = dependencies.pull ?? pull;
  const mkdirFn = dependencies.mkdir ?? mkdir;
  const cloneToFn = dependencies.cloneTo ?? cloneTo;
  const resolveHead = dependencies.resolveHeadSha ?? resolveHeadSha;
  const resolveRemote =
    dependencies.resolveRemoteRevision ?? resolveRemoteRevision;
  const checkHealth =
    dependencies.checkRepositoryHealth ?? checkRepositoryHealth;
  const readHead = async (): Promise<string | undefined> => {
    try {
      return await resolveHead(cachePath);
    } catch {
      return undefined;
    }
  };

  if (!existsSyncFn(cachePath)) {
    const fact = await context.getApply(
      {
        path: cachePath,
        source,
        ...(branch !== undefined && { ref: branch }),
      },
      async (): Promise<PluginApplyFact> => {
        try {
          await mkdirFn(dirname(cachePath), { recursive: true });
          const start = performance.now();
          await cloneToFn(source, cachePath, branch);
          const durationMs = Math.round(performance.now() - start);
          const postCommit = await readHead();
          return {
            success: true,
            changed: true,
            ...(postCommit !== undefined && { postCommit }),
            durationMs,
          };
        } catch (error) {
          return { success: false, changed: false, error };
        }
      },
    );

    if (fact.success) {
      return {
        success: true,
        action: 'fetched',
        cachePath,
        changed: true,
        ...(fact.durationMs !== undefined && { durationMs: fact.durationMs }),
        ...(branch && { resolvedRef: branch }),
        ...(fact.postCommit && { resolvedSha: fact.postCommit }),
      };
    }

    const error = fact.error;
    if (error instanceof GitCloneError) {
      if (error.isAuthError) {
        return {
          success: false,
          action: 'skipped',
          cachePath,
          changed: false,
          error: `Authentication failed for ${remoteName}.\n  Check your SSH keys or git credentials.`,
        };
      }
      if (error.isTimeout) {
        return {
          success: false,
          action: 'skipped',
          cachePath,
          changed: false,
          error: `Clone timed out for ${remoteName}.\n  Check your network connection.`,
        };
      }
    }
    return {
      success: false,
      action: 'skipped',
      cachePath,
      changed: false,
      error: `Failed to fetch plugin: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let remote: RemoteRevisionResult;
  try {
    remote = await context.getRemote(source, branch, () =>
      resolveRemote(source, branch),
    );
  } catch {
    remote = { status: 'unresolved', reason: 'failed' };
  }

  const failure = (error: string): FetchResult =>
    ({ success: false, action: 'skipped', cachePath, changed: false, error });
  if (strict && remote.status !== 'resolved') {
    return failure('Could not verify the upstream revision. Retry the update.');
  }
  const expectedRef = remote.status === 'resolved' ? remote.ref : branch;
  const identity = {
    path: cachePath,
    source,
    ...(expectedRef !== undefined && { ref: expectedRef }),
  };
  if (remote.status === 'resolved') {
    let health: RepositoryHealthResult;
    try {
      health = await context.getHealth(identity, () =>
        checkHealth(cachePath, {
          source,
          ref: remote.ref,
          head: remote.commit,
        }),
      );
    } catch (error) {
      health = {
        status: 'unhealthy',
        reason: 'inspection-failed',
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    if (health.status === 'healthy') {
      return {
        success: true,
        action: 'updated',
        cachePath,
        changed: false,
        ...(branch && { resolvedRef: branch }),
        resolvedSha: remote.commit,
      };
    }
    if (strict && health.reason !== 'head-mismatch') {
      return failure(`Cannot safely refresh the cached plugin (${health.reason}).`);
    }
  }

  const fact = await context.getApply(
    identity,
    async (): Promise<PluginApplyFact> => {
      const preCommit = await readHead();
      try {
        const start = performance.now();
        if (strict && remote.status === 'resolved') {
          // Ignore any unrelated upstream configured on this local branch.
          await createGit(cachePath).raw(['pull', '--ff-only', source, remote.commit]);
        } else {
          await pullFn(cachePath);
        }
        const durationMs = Math.round(performance.now() - start);
        const postCommit = await readHead();
        return {
          success: true,
          ...(preCommit !== undefined && { preCommit }),
          ...(postCommit !== undefined && { postCommit }),
          changed:
            !preCommit ||
            !postCommit ||
            preCommit.toLowerCase() !== postCommit.toLowerCase(),
          durationMs,
        };
      } catch (error) {
        const postCommit = await readHead();
        return {
          success: false,
          ...(preCommit !== undefined && { preCommit }),
          ...(postCommit !== undefined && { postCommit }),
          changed: false,
          error,
        };
      }
    },
  );

  if (!fact.success) {
    if (strict) return failure('Could not refresh and verify the cached plugin. Retry the update.');
    const retainedCommit = fact.postCommit ?? fact.preCommit;
    if (!retainedCommit) {
      return {
        success: false,
        action: 'skipped',
        cachePath,
        changed: false,
        error: `Failed to update cached plugin: ${fact.error instanceof Error ? fact.error.message : String(fact.error)}`,
      };
    }
    return {
      success: true,
      action: 'skipped',
      cachePath,
      changed: false,
      ...(branch && { resolvedRef: branch }),
      ...(parsed.type === 'git' && {
        error: `Failed to update cached plugin: ${fact.error instanceof Error ? fact.error.message : String(fact.error)}`,
      }),
      resolvedSha: retainedCommit,
    };
  }

  // Another declaration may have performed the shared pull. Verify its result too.
  if (strict && remote.status === 'resolved') {
    const verified = await checkHealth(cachePath, { source, ref: remote.ref, head: remote.commit });
    if (verified.status !== 'healthy') return failure('Updated checkout failed verification.');
  }

  return {
    success: true,
    action: 'updated',
    cachePath,
    changed: fact.changed,
    ...(fact.durationMs !== undefined && { durationMs: fact.durationMs }),
    ...(branch && { resolvedRef: branch }),
    ...(fact.postCommit && { resolvedSha: fact.postCommit }),
  };
}
/**
 * Update a single plugin by pulling from remote.
 * Handles both marketplace-embedded and external plugins.
 *
 * @param pluginSpec - Plugin spec (e.g., "plugin@marketplace" or GitHub URL)
 * @param deps - Dependencies for marketplace operations (lazy loaded to avoid circular imports)
 */
export async function applyPluginUpdate(
  pluginSpec: string,
  deps: UpdatePluginDeps,
  context?: UpdateContext,
): Promise<InstalledPluginUpdateResult> {
  const fetchForUpdate =
    context && !deps.fetchFn
      ? (url: string) =>
          fetchPluginForUpdate(url, deps.updateFetchDeps ?? {}, context)
      : (deps.fetchFn ?? fetchPlugin);

  // Handle plugin@marketplace format
  const parsed = deps.parsePluginSpec(pluginSpec);
  if (!parsed) {
    // A direct remote source or local path
    if (isRemotePluginSource(pluginSpec)) {
      // Direct remote source - update the cached repo
      const result = await fetchForUpdate(pluginSpec);
      return {
        plugin: pluginSpec,
        success: result.success,
        action:
          result.action === 'updated'
            ? 'updated'
            : result.success
              ? 'skipped'
              : 'failed',
        ...(result.error && { error: result.error }),
        ...(context && {
          changed: result.success ? (result.changed ?? false) : false,
        }),
      };
    }

    // Local path - nothing to update
    return {
      plugin: pluginSpec,
      success: true,
      action: 'skipped',
      ...(context && { changed: false }),
    };
  }

  // Get marketplace info (with source location fallback for owner/repo format)
  const sourceLocation =
    parsed.owner && parsed.repo ? `${parsed.owner}/${parsed.repo}` : undefined;
  const registration = await deps.getMarketplaceRegistration(
    parsed.marketplaceName,
    sourceLocation,
  );
  if (!registration) {
    return {
      plugin: pluginSpec,
      success: false,
      action: 'failed',
      error: `Marketplace not found: ${parsed.marketplaceName}`,
      ...(context && { changed: false }),
    };
  }
  const marketplace = registration.entry;

  const accessError = deps.validateMarketplaceAccess(
    marketplace,
    registration.registryPath,
    registration.key,
  );
  if (accessError) {
    return {
      plugin: pluginSpec,
      success: false,
      action: 'failed',
      error: accessError,
      ...(context && { changed: false }),
    };
  }

  // Registry keys are authoritative. Manifest names can differ for legacy or
  // manually edited entries, especially when lookup fell back to source.
  const marketplaceKey = registration.key;

  // Parse marketplace manifest to determine if plugin is embedded or external
  const manifestResult = await deps.parseMarketplaceManifest(marketplace.path);
  if (!manifestResult.success || !manifestResult.data) {
    // No manifest - update the marketplace itself (plugin might be in directory)
    const updateResults = await deps.updateMarketplace(marketplaceKey);
    const result = updateResults[0];
    return {
      plugin: pluginSpec,
      success: result?.success ?? false,
      action: result?.success ? 'updated' : 'failed',
      ...(result?.error && { error: result.error }),
      ...(context && {
        changed: result?.success ? (result.changed ?? false) : false,
      }),
    };
  }

  // Find plugin entry in manifest
  const pluginEntry = manifestResult.data.plugins.find(
    (candidate) => candidate.name === parsed.plugin,
  );

  if (!pluginEntry) {
    // Plugin not in manifest - update marketplace and hope for the best
    const updateResults = await deps.updateMarketplace(marketplaceKey);
    const result = updateResults[0];
    return {
      plugin: pluginSpec,
      success: result?.success ?? false,
      action: result?.success ? 'updated' : 'failed',
      ...(result?.error && { error: result.error }),
      ...(context && {
        changed: result?.success ? (result.changed ?? false) : false,
      }),
    };
  }

  // Check if embedded (string path) or external (url object)
  if (typeof pluginEntry.source === 'string') {
    // Embedded plugin - update the marketplace
    const updateResults = await deps.updateMarketplace(marketplaceKey);
    const result = updateResults[0];
    return {
      plugin: pluginSpec,
      success: result?.success ?? false,
      action: result?.success ? 'updated' : 'failed',
      ...(result?.error && { error: result.error }),
      ...(context && {
        changed: result?.success ? (result.changed ?? false) : false,
      }),
    };
  }

  // External plugin - update both marketplace (for manifest changes) and the cached repo
  const url = pluginEntry.source.url;
  let marketplaceChanged = false;

  // Update the marketplace first (in case manifest changed)
  if (marketplace.source.type === 'github') {
    const marketplaceResult = (await deps.updateMarketplace(marketplaceKey))[0];
    marketplaceChanged =
      marketplaceResult?.success === true && marketplaceResult.changed === true;
  }

  // Update the external plugin cache. Its public result remains authoritative.
  const fetchResult = await fetchForUpdate(url);
  return {
    plugin: pluginSpec,
    success: fetchResult.success,
    action:
      fetchResult.action === 'updated'
        ? 'updated'
        : fetchResult.success
          ? 'skipped'
          : 'failed',
    ...(fetchResult.error && { error: fetchResult.error }),
    ...(context && {
      changed:
        marketplaceChanged ||
        (fetchResult.success && fetchResult.changed === true),
    }),
  };
}

/**
 * Update a single plugin. Classification happens first so a checkout that is
 * already current is reported as skipped instead of being re-applied.
 */
export async function updatePlugin(
  pluginSpec: string,
  deps: UpdatePluginDeps,
  context?: UpdateContext,
): Promise<InstalledPluginUpdateResult> {
  const check = await checkPluginUpdate(
    pluginSpec,
    { ...deps, ...(deps.updateFetchDeps ?? {}) },
    context,
  );
  if (check.status === 'up-to-date') {
    return {
      plugin: pluginSpec,
      success: true,
      action: 'skipped',
      ...(context && { changed: false }),
    };
  }
  if (check.status === 'failed') {
    return {
      plugin: pluginSpec,
      success: false,
      action: 'failed',
      ...(check.error && { error: check.error }),
      ...(context && { changed: false }),
    };
  }
  return applyPluginUpdate(pluginSpec, deps, context);
}
