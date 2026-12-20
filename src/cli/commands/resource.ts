import { command, option, optional, string } from 'cmd-ts';
import { getHomeDir } from '../../constants.js';
import {
  getProfileRoot,
  resolveProfileRuntimeOptions,
} from '../../core/profile/plan.js';
import {
  listResources,
  type ResourceInventoryOptions,
} from '../../core/resource-inventory.js';
import { ProfileNameSchema } from '../../models/workspace-config.js';
import { buildDescription, conciseSubcommands } from '../help.js';
import { isJsonMode, jsonOutput } from '../json-output.js';
import { resourceListMeta } from '../metadata/resource.js';
import { terminalSafe } from '../terminal-output.js';

const listCmd = command({
  name: 'list',
  description: buildDescription(resourceListMeta),
  args: {
    scope: option({
      type: optional(string),
      long: 'scope',
      short: 's',
      description: 'project (default) or user',
    }),
    profile: option({
      type: optional(string),
      long: 'profile',
      description: 'Named profile to inspect',
    }),
  },
  handler: async ({ scope, profile }) => {
    try {
      if (scope !== undefined && profile !== undefined)
        throw new Error('Choose --scope or --profile.');
      if (scope !== undefined && scope !== 'project' && scope !== 'user')
        throw new Error('Expected --scope project or user.');
      if (
        profile !== undefined &&
        !ProfileNameSchema.safeParse(profile).success
      )
        throw new Error('Invalid profile name.');

      const homeDir = getHomeDir();
      const destination: ResourceInventoryOptions =
        profile !== undefined
          ? {
              scope: 'profile',
              root: getProfileRoot(
                resolveProfileRuntimeOptions({ homeDir }),
                profile,
              ),
            }
          : {
              scope: scope ?? 'project',
              root: scope === 'user' ? homeDir : process.cwd(),
            };
      const resources = await listResources(destination);
      if (isJsonMode()) {
        jsonOutput({
          success: true,
          command: resourceListMeta.command,
          data: { resources },
        });
        return;
      }
      if (!resources.length) console.log('No resources found.');
      for (const item of resources) {
        const hints = [
          item.source && `source=${item.source}`,
          item.commit && `commit=${item.commit}`,
          item.skillName && `skillName=${item.skillName}`,
          item.installMode && `installMode=${item.installMode}`,
          item.via && `via=${item.via}`,
          item.locallyModified !== undefined &&
            `locallyModified=${item.locallyModified}`,
        ].filter(Boolean);
        console.log(
          terminalSafe(
            `${item.name}  ${item.resourceKind}  ${item.trackingStatus}  ${item.scope}  ${item.clients.join(', ')}  ${item.path}${hints.length ? `  ${hints.join('  ')}` : ''}`,
          ),
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isJsonMode())
        jsonOutput({
          success: false,
          command: resourceListMeta.command,
          error: message,
        });
      else console.error(terminalSafe(message));
      process.exitCode = 1;
    }
  },
});

export const resourceCmd = conciseSubcommands({
  name: 'resource',
  description: 'Inspect installed agent resources',
  cmds: { list: listCmd },
});
