import { isDeepStrictEqual } from 'node:util';
import { getHomeDir } from '../constants.js';
import type { SyncState } from '../models/sync-state.js';
import { mcpClientIdsForScope } from '../models/client-mapping.js';
import type {
  ClientType,
  WorkspaceConfig,
} from '../models/workspace-config.js';
import {
  syncClaudeMcpConfig,
  syncClaudeMcpServersViaCli,
} from './claude-mcp.js';
import { syncCodexMcpServers } from './codex-mcp.js';
import { getCopilotMcpConfigPath } from './copilot-mcp.js';
import { applyMcpProxy } from './mcp-proxy.js';
import type { ValidatedPlugin } from './sync.js';
import { getPreviouslySyncedMcpServers, type McpScope } from './sync-state.js';
import { getUniversalMcpConfigPath } from './universal-mcp.js';
import {
  collectMcpServers,
  type McpMergeResult,
} from './vscode-mcp.js';

const USER_MCP_CLIENTS: ReadonlySet<ClientType> = new Set(
  mcpClientIdsForScope('user'),
);

export interface SyncUserMcpAdaptersOptions {
  validPlugins: ValidatedPlugin[];
  config: WorkspaceConfig;
  previousState: SyncState | null;
  syncClients: ClientType[];
  dryRun?: boolean;
  force?: boolean;
}

export interface SyncUserMcpAdaptersResult {
  mcpResults: Partial<Record<McpScope, McpMergeResult>>;
  warnings: string[];
  trackedServers: Partial<Record<McpScope, string[]>>;
  complete: boolean;
}

/**
 * Reconcile ordinary user-scoped MCP destinations using the same ownership
 * semantics as a full user workspace sync.
 */
export async function syncUserMcpAdapters({
  validPlugins,
  config,
  previousState,
  syncClients,
  dryRun = false,
  force = false,
}: SyncUserMcpAdaptersOptions): Promise<SyncUserMcpAdaptersResult> {
  const warnings: string[] = [];
  const mcpResults: Partial<Record<McpScope, McpMergeResult>> = {};
  const trackedServers: Partial<Record<McpScope, string[]>> = {};
  const previousCopilotServers = getPreviouslySyncedMcpServers(previousState, 'copilot');
  const reconcileCopilot = previousCopilotServers.length > 0 ||
    syncClients.includes('copilot') || syncClients.includes('vscode');
  const collectionWarnings = new Set<string>();

  function getServersForClient(client: ClientType): Map<string, unknown> {
    const { servers, warnings: collectWarnings } = collectMcpServers(
      validPlugins,
      config.mcpServers,
      client,
    );
    for (const warning of collectWarnings) collectionWarnings.add(warning);
    return applyMcpProxy(servers, client, config.mcpProxy);
  }
  const serversByClient = new Map<ClientType, Map<string, unknown>>();
  let allServers: Map<string, unknown>;
  try {
    allServers = collectMcpServers(validPlugins, config.mcpServers).servers;
    for (const client of syncClients) {
      if (USER_MCP_CLIENTS.has(client)) serversByClient.set(client, getServersForClient(client));
    }
  } catch (error) {
    const warning = `MCP collection failed; existing configuration and ownership retained: ${error instanceof Error ? error.message : String(error)}`;
    warnings.push(warning);
    const destinations = new Set(syncClients);
    if (reconcileCopilot) destinations.add('copilot');
    destinations.delete('vscode');
    for (const client of destinations) {
      if (!USER_MCP_CLIENTS.has(client)) continue;
      const scope = client as McpScope;
      const tracked = getPreviouslySyncedMcpServers(previousState, scope);
      mcpResults[scope] = {
        added: 0, skipped: 0, overwritten: 0, removed: 0,
        addedServers: [], skippedServers: [], overwrittenServers: [], removedServers: [],
        trackedServers: tracked, warnings: [warning], authoritative: false,
      };
      trackedServers[scope] = tracked;
    }
    return { mcpResults, warnings, trackedServers, complete: false };
  }

  warnings.push(...collectionWarnings);

  if (syncClients.includes('codex')) {
    const result = await syncCodexMcpServers(validPlugins, {
      dryRun,
      trackedServers: getPreviouslySyncedMcpServers(previousState, 'codex'),
      serverOverrides: serversByClient.get('codex')!,
    });
    warnings.push(...result.warnings);
    mcpResults.codex = result;
    trackedServers.codex = result.trackedServers;
  }

  if (syncClients.includes('claude')) {
    const result = await syncClaudeMcpServersViaCli(validPlugins, {
      dryRun,
      trackedServers: getPreviouslySyncedMcpServers(previousState, 'claude'),
      serverOverrides: serversByClient.get('claude')!,
    });
    warnings.push(...result.warnings);
    mcpResults.claude = result;
    trackedServers.claude = result.trackedServers;
  }

  if (reconcileCopilot) {
    // Both clients read the same user file. Keep the explicit Copilot definition
    // on a name conflict so enabling VS Code preserves the existing destination.
    const sharedServers = new Map(serversByClient.get('copilot'));
    for (const [name, server] of serversByClient.get('vscode') ?? []) {
      if (!sharedServers.has(name)) {
        sharedServers.set(name, server);
      } else if (!isDeepStrictEqual(sharedServers.get(name), server)) {
        warnings.push(`MCP server '${name}' has different vscode and copilot definitions; using the copilot definition in their shared user configuration`);
      }
    }
    const result = syncClaudeMcpConfig(validPlugins, {
      dryRun,
      force,
      configPath: getCopilotMcpConfigPath(),
      trackedServers: previousCopilotServers,
      serverOverrides: sharedServers,
    });
    warnings.push(...result.warnings);
    mcpResults.copilot = result;
    trackedServers.copilot = result.trackedServers;
  }

  if (syncClients.includes('universal')) {
    const result = syncClaudeMcpConfig(validPlugins, {
      dryRun,
      force,
      configPath: getUniversalMcpConfigPath(getHomeDir()),
      trackedServers: getPreviouslySyncedMcpServers(previousState, 'universal'),
      serverOverrides: serversByClient.get('universal')!,
    });
    warnings.push(...result.warnings);
    mcpResults.universal = result;
    trackedServers.universal = result.trackedServers;
  }

  if (allServers.size > 0) {
    for (const client of syncClients) {
      if (!USER_MCP_CLIENTS.has(client)) {
        warnings.push(`MCP servers not synced for ${client} (not supported at user scope)`);
      }
    }
  }

  return {
    mcpResults,
    warnings,
    trackedServers,
    complete: Object.values(mcpResults).every(
      (result) => result?.authoritative !== false,
    ),
  };
}
