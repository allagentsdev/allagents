import type { AgentCommandMeta } from '../help.js';

export const skillsListMeta: AgentCommandMeta = {
  command: 'skill list',
  description: 'List all skills from installed plugins',
  whenToUse: 'To see available skills and their enabled/disabled status',
  examples: [
    'allagents skill list',
    'allagents skill list --scope user',
    'allagents --json=name,plugin skill list',
  ],
  expectedOutput: 'Lists skills grouped by plugin with enabled/disabled status',
  options: [
    {
      flag: '--scope',
      short: '-s',
      type: 'string',
      description: 'Scope: "project" (default) or "user"',
    },
  ],
  outputSchema: {
    skills: [{ name: 'string', plugin: 'string', disabled: 'boolean' }],
  },
  jsonFields: ['name', 'plugin', 'disabled'] as const,
};

export const skillsRemoveMeta: AgentCommandMeta = {
  command: 'skill remove',
  description: 'Disable a skill (exclude from sync)',
  whenToUse: 'To prevent a specific skill from being synced to your workspace',
  examples: [
    'allagents skill remove brainstorming',
    'allagents skill remove brainstorming --plugin superpowers',
    'allagents skill remove brainstorming --scope user',
  ],
  expectedOutput: 'Confirms skill was disabled and runs sync',
  positionals: [
    {
      name: 'skill',
      type: 'string',
      required: true,
      description: 'Skill name to disable',
    },
  ],
  options: [
    {
      flag: '--yes',
      short: '-y',
      type: 'boolean',
      description:
        'Approve legacy VS Code repository write-back without prompting',
    },
    {
      flag: '--scope',
      short: '-s',
      type: 'string',
      description: 'Scope: "project" (default) or "user"',
    },
    {
      flag: '--plugin',
      short: '-p',
      type: 'string',
      description: 'Plugin name (required if skill exists in multiple plugins)',
    },
  ],
  outputSchema: {
    skill: 'string',
    plugin: 'string',
    syncResult: { copied: 'number', failed: 'number' },
  },
};

const skillIdentity = {
  name: 'string',
  scope: 'string',
  subpath: 'string',
  source: 'string',
};

export const skillsUpdateMeta: AgentCommandMeta = {
  command: 'skill update',
  description:
    'Update installed skills and safely reconcile skills deleted upstream',
  whenToUse:
    'To refresh project or user skills while preserving local copies unless an interactive deletion is explicitly confirmed',
  examples: [
    'allagents skill update',
    'allagents skill update code-review glow-api',
    'allagents skill update --scope user',
    'allagents skill update --scope all',
    'allagents skill update --yes',
    'allagents --json skill update --scope project',
  ],
  expectedOutput:
    'Reports changed and unchanged skills and newly available upstream skills; JSON and redirected output remain one-shot and batched. Reports updated, removed, retained, skipped, failed, or cancelled refresh units.',
  positionals: [
    {
      name: 'skills',
      type: 'string',
      required: false,
      description:
        'Optional installed skill names or qualified subpaths to update',
    },
  ],
  options: [
    {
      flag: '--scope',
      short: '-s',
      type: 'string',
      description: 'Scope: project, user, or all',
    },
    {
      flag: '--yes',
      short: '-y',
      type: 'boolean',
      description:
        'Run without prompts (deleted-upstream skills are retained, not removed)',
    },
  ],
  outputSchema: {
    scopes: ['string'],
    results: [
      {
        id: 'string',
        source: 'string',
        status: 'string',
        skillCounts: {
          updated: 'number',
          unchanged: 'number?',
          removed: 'number',
          retained: 'number',
        },
        available: [skillIdentity],
        error: 'string?',
      },
    ],
    syncedScopes: ['string'],
    skippedLocalSources: ['string'],
    summary: {
      updated: 'number',
      unchanged: 'number',
      removed: 'number',
      retained: 'number',
      skipped: 'number',
      failed: 'number',
      cancelled: 'number',
    },
  },
  jsonFields: [
    'id',
    'source',
    'status',
    'available',
    'skillCounts',
    'error',
  ] as const,
};

export const skillsCheckMeta: AgentCommandMeta = {
  command: 'skill check',
  description:
    'Check installed skills for upstream changes without applying them',
  whenToUse:
    'Review updates, deletions and newly available skills before running skill update',
  examples: [
    'allagents skill check',
    'allagents skill check review --scope user',
    'allagents --json skill check --scope all',
  ],
  expectedOutput:
    'Lists changed, unchanged, deleted and new skills by source with GitHub comparison links when available.',
  positionals: [
    {
      name: 'skills',
      type: 'string',
      required: false,
      description: 'Installed skill names or qualified subpaths to check',
    },
  ],
  options: [
    {
      flag: '--scope',
      short: '-s',
      type: 'string',
      description: 'Scope: project, user, or all',
    },
  ],
  jsonFields: [
    'source',
    'status',
    'blockedByOutOfScope',
    'revisions',
    'changed',
    'unchanged',
    'deleted',
    'available',
    'error',
  ],
  outputSchema: {
    scopes: ['string'],
    results: [
      {
        source: 'string',
        status: 'string',
        blockedByOutOfScope: 'boolean',
        error: 'string?',
        revisions: [{ from: 'string', to: 'string', compareUrl: 'string?' }],
        changed: [skillIdentity],
        unchanged: [skillIdentity],
        deleted: [skillIdentity],
        available: [skillIdentity],
      },
    ],
    skippedLocalSources: ['string'],
  },
};

export const skillsSearchMeta: AgentCommandMeta = {
  command: 'skill search',
  description:
    'Search GitHub for skills by querying SKILL.md files via the Code Search API. Results are ranked by relevance, with skill-name matches first. In TTY mode, shows a filter-as-you-type multi-select picker and offers to install the selected skills.',
  whenToUse:
    'To discover available skills from public GitHub repositories without leaving the CLI. Bridges "I want a skill that does X" → install.',
  examples: [
    'allagents skill search terraform',
    'allagents skill pr-search',
    'allagents skill "pr search"',
    'allagents skill search terraform --owner hashicorp',
    'allagents skill search docs --page 2 --limit 10',
    'allagents --json skill search docs --limit 5',
  ],
  expectedOutput:
    'Skills ranked by relevance: repo, skill name, stars, description. In TTY mode, followed by a searchable multi-select install prompt.',
  positionals: [
    {
      name: 'query',
      type: 'string',
      required: true,
      description: 'Search query (≥2 characters).',
    },
  ],
  options: [
    {
      flag: '--owner',
      type: 'string',
      description: 'Scope to a single GitHub owner (org or user).',
    },
    {
      flag: '--page',
      type: 'string',
      description: 'Result page (1-indexed, default 1).',
    },
    {
      flag: '--limit',
      type: 'string',
      description: 'Results per page (1–100, default 15).',
    },
  ],
  outputSchema: {
    query: 'string',
    items: [
      {
        name: 'string',
        namespace: 'string',
        repo: 'string',
        path: 'string',
        description: 'string',
        sha: 'string',
        stars: 'number',
      },
    ],
    total: 'number',
    truncated: 'boolean',
  },
};

export const skillsAddMeta: AgentCommandMeta = {
  command: 'skill add',
  description:
    'Add a skill from a plugin, or re-enable a previously disabled skill',
  whenToUse:
    'To add a skill from a GitHub repo or marketplace plugin, or to re-enable a skill that was previously disabled',
  examples: [
    'allagents skill add ReScienceLab/opc-skills',
    'allagents skill add reddit --from ReScienceLab/opc-skills',
    'allagents skill add reddit --from ReScienceLab/opc-skills --ref v2',
    'allagents skill add NousResearch/hermes-agent --skill llm-wiki',
    'allagents skill add NousResearch/hermes-agent --skill llm-wiki,dogfood',
    'allagents skill add NousResearch/hermes-agent --list',
    'allagents skill add NousResearch/hermes-agent --all',
    'allagents skill add https://github.com/owner/repo/tree/main/skills/my-skill',
    'allagents skill add brainstorming',
    'allagents skill add brainstorming --plugin superpowers',
    'allagents skill add --list --from rstackjs/agent-skills',
    'allagents skill add --all --from rstackjs/agent-skills',
  ],
  expectedOutput: 'Confirms skill was enabled and runs sync',
  positionals: [
    {
      name: 'skill-or-source',
      type: 'string',
      required: false,
      description:
        'A skill name (re-enable an installed skill, or pair with --from to install from a source); ' +
        'a plugin source without subpath (owner/repo, gh:owner/repo, or https://github.com/owner/repo — ' +
        'installs all skills from that repo without needing any flags); ' +
        'or a deep GitHub URL with a subpath pointing to a specific skill file.',
    },
  ],
  options: [
    {
      flag: '--scope',
      short: '-s',
      type: 'string',
      description: 'Scope: "project" (default) or "user"',
    },
    {
      flag: '--client',
      short: '-c',
      type: 'string',
      description: 'Comma-separated clients for this skill source',
    },
    {
      flag: '--yes',
      short: '-y',
      type: 'boolean',
      description:
        'Run without prompts using configured or default scope and clients',
    },
    {
      flag: '--plugin',
      short: '-p',
      type: 'string',
      description: 'Plugin name (required if skill exists in multiple plugins)',
    },
    {
      flag: '--from',
      short: '-f',
      type: 'string',
      description:
        'Plugin source (GitHub URL, owner/repo, or plugin@marketplace) to install the skill from. Omit when the positional is already a source.',
    },
    {
      flag: '--skill',
      type: 'string',
      description:
        'Comma-separated skill names to install when the positional is a plugin source (e.g., `skill add owner/repo --skill foo,bar`).',
    },
    {
      flag: '--ref',
      type: 'string',
      description:
        'Git tag or branch to use for the source. Mutually exclusive with an inline @ref.',
    },
    {
      flag: '--list',
      short: '-l',
      type: 'boolean',
      description: 'List skills available at the source without installing',
    },
    {
      flag: '--all',
      type: 'boolean',
      description: 'Install every skill from the source',
    },
  ],
  outputSchema: {
    skill: 'string',
    plugin: 'string',
    syncResult: { copied: 'number', failed: 'number' },
    requestedRef: 'string?',
  },
};
