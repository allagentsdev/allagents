import type { AgentCommandMeta } from '../help.js';

export const resourceListMeta: AgentCommandMeta = {
  command: 'resource list',
  description: 'List tracked and untracked skills, hooks, and instructions',
  whenToUse:
    'Inspect resources visible to clients in a project, user home, or named profile',
  examples: [
    'allagents resource list',
    'allagents --json resource list --profile engineer',
  ],
  expectedOutput:
    'Resource kind, name, path, clients, scope, and tracking status',
  skipUpdateCheck: true,
  options: [
    {
      flag: '--scope',
      short: '-s',
      type: 'string',
      choices: ['project', 'user'],
      description: 'Inspect the current project (default) or user home',
    },
    {
      flag: '--profile',
      type: 'string',
      description: 'Inspect one named profile',
    },
  ],
  jsonFields: [
    'resourceKind',
    'name',
    'scope',
    'path',
    'aliases',
    'clients',
    'trackingStatus',
    'source',
  ],
};
