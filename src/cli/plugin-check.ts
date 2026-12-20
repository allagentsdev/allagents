import {
  findMarketplaceRegistration,
  getMarketplaceAccessError,
  parsePluginSpec,
} from '../core/marketplace.js';
import { checkPluginUpdate, type PluginUpdateCheck } from '../core/plugin.js';
import type { UpdateContext } from '../core/update-context.js';
import { parseMarketplaceManifest } from '../utils/marketplace-manifest-parser.js';
import { terminalSafe } from './terminal-output.js';

export function pluginCheckDeps(workspacePath?: string) {
  return {
    parsePluginSpec,
    getMarketplaceRegistration: (name: string, location?: string) =>
      findMarketplaceRegistration(name, location, workspacePath),
    validateMarketplaceAccess: getMarketplaceAccessError,
    parseMarketplaceManifest,
  };
}

interface Declaration {
  spec: string;
  effectiveSpec: string;
  scope: 'project' | 'user';
  configIndex: number;
  workspacePath: string;
  file: boolean;
  native: boolean;
}

export type DeclaredPluginCheck = Omit<PluginUpdateCheck, 'status'> &
  Pick<Declaration, 'scope' | 'configIndex' | 'file' | 'native'> & {
    status: 'available' | 'up-to-date' | 'local' | 'unknown' | 'failed';
  };

/** A Git revision only describes the file installation, even in a mixed declaration. */
export async function checkDeclaredPlugin(
  { spec, effectiveSpec, scope, configIndex, workspacePath, file, native }: Declaration,
  context: UpdateContext,
): Promise<DeclaredPluginCheck> {
  const identity = { plugin: spec, scope, configIndex, file, native };
  if (!file) return { ...identity, status: 'unknown' };
  try {
    const result = await checkPluginUpdate(
      effectiveSpec,
      { ...pluginCheckDeps(scope === 'project' ? workspacePath : undefined), inspect: true },
      context,
    );
    return {
      ...result,
      ...identity,
      status: result.status === 'not-remote' ? 'local' : result.status,
    };
  } catch (error) {
    return {
      ...identity,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function formatPluginCheck(result: DeclaredPluginCheck): string {
  const { status, currentSha, upstreamSha, compareUrl, error, native } = result;
  const labels = {
    available: 'Update available',
    'up-to-date': 'Up to date',
    local: 'Local source',
    unknown: native ? 'Native update status unknown' : 'No file target',
    failed: 'Check failed',
  };
  let line = labels[status];
  if (currentSha) line += `  ${currentSha.slice(0, 8)}`;
  if (upstreamSha && upstreamSha !== currentSha) line += ` → ${upstreamSha.slice(0, 8)}`;
  if (error) line += `  ${terminalSafe(error)}`;
  if (native && result.file) line += ' (files only, native unchecked)';
  return compareUrl ? `${line}\n  ${compareUrl}` : line;
}
