import {
  findMarketplaceRegistration,
  getMarketplaceAccessError,
  parsePluginSpec,
  pluginMarketplaceLocation,
  resolvePluginSpec,
} from '../core/marketplace.js';
import { checkPluginUpdate, type PluginUpdateCheck } from '../core/plugin.js';
import type { UpdateContext } from '../core/update-context.js';
import { parseMarketplaceManifest } from '../utils/marketplace-manifest-parser.js';
import type { PluginSyncPlan } from '../core/sync.js';
import type { PluginEntry, WorkspaceConfig } from '../models/workspace-config.js';
import { formatPluginSource } from '../utils/plugin-path.js';
import { jsonOutput } from './json-output.js';
import { terminalSafe } from './terminal-output.js';

export function pluginCheckDeps(workspacePath?: string) {
  return {
    parsePluginSpec,
    getMarketplaceRegistration: (name: string, location?: string) =>
      findMarketplaceRegistration(name, location ?? pluginMarketplaceLocation({ marketplaceName: name }), workspacePath),
    resolveDirectoryPlugin: (spec: string, marketplacePathOverride: string) =>
      resolvePluginSpec(spec, { offline: true, marketplacePathOverride }),
    validateMarketplaceAccess: getMarketplaceAccessError,
    parseMarketplaceManifest,
  };
}

interface PluginIdentity {
  spec: string;
  effectiveSpec: string;
  scope: 'project' | 'user';
  configIndex: number;
}

export interface PluginUpdateEntry extends PluginIdentity {
  declaration: PluginEntry;
  clients: WorkspaceConfig['clients'];
  plan: PluginSyncPlan | undefined;
  errors: string[];
}

interface Declaration extends PluginIdentity {
  workspacePath: string;
  file: boolean;
  native: boolean;
  errors?: string[];
}

export type DeclaredPluginCheck = Omit<PluginUpdateCheck, 'status'> &
  Pick<Declaration, 'scope' | 'configIndex' | 'file' | 'native'> & {
    status: 'available' | 'up-to-date' | 'local' | 'unknown' | 'failed';
  };

/** A Git revision only describes the file installation, even in a mixed declaration. */
export async function checkDeclaredPlugin(
  { spec, effectiveSpec, scope, configIndex, workspacePath, file, native, errors }: Declaration,
  context: UpdateContext,
): Promise<DeclaredPluginCheck> {
  const identity = { plugin: spec, scope, configIndex, file, native };
  if (errors?.length) return { ...identity, status: 'failed', error: errors.join('; ') };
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

export async function runPluginCheck(entries: PluginUpdateEntry[], context: UpdateContext, json: boolean) {
  const results: DeclaredPluginCheck[] = [];
  const summary = { available: 0, 'up-to-date': 0, local: 0, unknown: 0, failed: 0 };
  for (const entry of entries) {
    const result = await checkDeclaredPlugin({
      ...entry,
      workspacePath: process.cwd(),
      file: Boolean(entry.plan?.clients.length),
      native: Boolean(entry.plan?.nativeClients.length),
    }, context);
    results.push(result);
    summary[result.status]++;
    if (!json) {
      const label = terminalSafe(formatPluginSource(entry.effectiveSpec));
      console.log(`${label} (${entry.scope})  ${formatPluginCheck(result)}`);
    }
  }
  if (json) {
    jsonOutput({ success: !summary.failed, command: 'plugin check', data: { results, summary } });
  } else {
    const counts = Object.entries(summary).filter(([, n]) => n).map(([label, n]) => `${n} ${label}`);
    console.log(counts.join(', ') || 'No plugins to check.');
  }
  if (summary.failed) process.exitCode = 1;
}
