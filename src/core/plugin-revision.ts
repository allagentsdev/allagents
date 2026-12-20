import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getHomeDir } from '../constants.js';
import type { MarketplacePluginEntry } from '../models/marketplace-manifest.js';
import type {
  PluginComponentPolicy,
  PluginComponents,
} from '../models/plugin-components.js';
import {
  parseRemotePluginSource,
  resolveRemotePluginPath,
} from '../utils/plugin-path.js';
import { resolveHeadSha } from './plugin.js';
import { isPluginSpec, isUnsafePluginRoot, resolvePluginSpec } from './marketplace.js';
import { selectPluginManifest } from './plugin-components.js';

export interface PluginRevision {
  root?: string;
  marketplaceEntry?: MarketplacePluginEntry;
  components?: PluginComponents;
  version?: string;
  revision?: string;
}

/** Inspect only installed files. Missing or broken sources must not hide other plugins. */
export async function resolvePluginRevision(
  source: string,
  workspacePath: string,
  scope: 'project' | 'user',
  componentPolicy: PluginComponentPolicy = {},
): Promise<PluginRevision> {
  const result: PluginRevision = {};
  try {
    let root: string;
    let checkout: string;
    if (isPluginSpec(source)) {
      const plugin = await resolvePluginSpec(source, {
        offline: true,
        componentPolicy,
        ...(scope === 'project' && { workspacePath }),
      });
      if (!plugin) return result;
      root = plugin.path;
      checkout = plugin.checkoutPath;
      if (plugin.components) result.components = plugin.components;
      if (plugin.marketplaceEntry)
        result.marketplaceEntry = plugin.marketplaceEntry;
    } else {
      const remote = parseRemotePluginSource(source);
      root = remote
        ? resolveRemotePluginPath(remote)
        : resolve(scope === 'user' ? getHomeDir() : workspacePath, source);
      checkout = remote?.cachePath ?? root;
    }
    if (!statSync(root).isDirectory() || isUnsafePluginRoot(root)) return {};
    result.root = root;
    // Never let Git walk up from an unversioned plugin into the user's project.
    if (existsSync(join(checkout, '.git'))) {
      const sha = await resolveHeadSha(checkout);
      if (sha && /^(?:[\da-f]{40}|[\da-f]{64})$/.test(sha))
        result.revision = sha;
    }
    if (!componentPolicy.skillOnly) {
      const selected = selectPluginManifest(root);
      const version =
        (selected === 'portable'
          ? JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8')).version
          : selected?.manifest.version) ?? result.marketplaceEntry?.version;
      if (
        typeof version === 'string' &&
        version.trim() &&
        !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(version)
      ) {
        result.version = version.trim();
      }
    }
  } catch {
    // Metadata is best effort. No cache repair, registration or network fallback.
  }
  return result;
}
