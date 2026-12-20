import chalk from 'chalk';
import {
  command,
  flag,
  option,
  optional,
  restPositionals,
  string,
} from 'cmd-ts';
import type {
  SkillUpdateSkillImpact,
  SkillUpdateUnit,
  SkillUpdateUnitExecution,
} from '../../core/skill-update.js';
import { parseGitHubSource } from '../../utils/git-source.js';
import { formatPluginSource } from '../../utils/plugin-path.js';
import { buildDescription } from '../help.js';
import { isJsonMode, jsonOutput } from '../json-output.js';
import {
  skillsCheckMeta,
  skillsUpdateMeta,
} from '../metadata/plugin-skills.js';
import {
  buildSkillUpdateInventory,
  executePreparedSkillUpdate,
  findUnmatchedSkillUpdateFilters,
  hasProjectSkillConfig,
  normalizeSkillUpdateScopes,
  prepareSkillUpdateFromInventory,
  resolveNonInteractiveSkillUpdateDecisions,
  skillUpdateExitCode,
  skillUpdateSummary,
  unitDisplayName,
  unitSourceDisplayName,
} from '../skill-update.js';
import { terminalSafe } from '../terminal-output.js';

class SkillUpdateUsageError extends Error {}

function renderSkillUpdateResult(
  unitResult: SkillUpdateUnitExecution,
  source: string,
): void {
  const label = terminalSafe(source);
  switch (unitResult.status) {
    case 'updated':
      if (!unitResult.skillCounts.updated && unitResult.skillCounts.unchanged) {
        console.log(`${chalk.dim('–')} Unchanged ${label}`);
      } else {
        console.log(`${chalk.green('✓')} Updated ${label}`);
      }
      break;
    case 'removed':
      console.log(
        `${chalk.green('✓')} Removed deleted skills and updated ${label}`,
      );
      break;
    case 'retained':
      console.log(
        `${chalk.yellow('!')} Kept local copies and skipped updates for ${label}`,
      );
      break;
    case 'skipped':
      console.log(`${chalk.dim('–')} Skipped ${label}`);
      break;
    case 'cancelled':
      console.log(`${chalk.yellow('!')} Update cancelled before changes`);
      break;
    case 'failed':
      console.error(
        `${chalk.red('✗')} Failed ${label}${unitResult.error ? `: ${terminalSafe(unitResult.error)}` : ''}`,
      );
      break;
  }
}

type SkillDisplayLabels = ReadonlyMap<SkillUpdateSkillImpact, string>;

function buildSkillDisplayLabels(units: SkillUpdateUnit[]): SkillDisplayLabels {
  const counts = new Map<string, number>();
  for (const unit of units) {
    for (const skill of [
      ...unit.survivors,
      ...unit.deleted,
      ...(unit.available ?? []),
    ]) {
      counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
    }
  }

  const labels = new Map<SkillUpdateSkillImpact, string>();
  for (const unit of units) {
    for (const skill of [
      ...unit.survivors,
      ...unit.deleted,
      ...(unit.available ?? []),
    ]) {
      const label =
        counts.get(skill.name) === 1
          ? skill.name
          : `${skill.name} (${skill.scope}, ${formatPluginSource(skill.source)}:${skill.subpath})`;
      labels.set(skill, terminalSafe(label));
    }
  }
  return labels;
}

function skillDisplayName(
  skill: SkillUpdateSkillImpact,
  labels: SkillDisplayLabels,
): string {
  return labels.get(skill) ?? terminalSafe(skill.name);
}

function renderSkillApplyStart(
  unit: SkillUpdateUnit,
  labels: SkillDisplayLabels,
): void {
  for (const skill of unit.survivors) {
    if (skill.unchanged) continue;
    console.log(`Updating ${skillDisplayName(skill, labels)}…`);
  }
  for (const skill of unit.deleted) {
    console.log(`Removing ${skillDisplayName(skill, labels)}…`);
  }
}

function renderProgressiveSkillUpdateResult(
  unitResult: SkillUpdateUnitExecution,
  unit: SkillUpdateUnit | undefined,
  labels: SkillDisplayLabels,
): void {
  if (unitResult.status === 'updated' || unitResult.status === 'removed') {
    for (const skill of unit?.survivors ?? []) {
      const status = skill.unchanged
        ? chalk.dim('– Unchanged')
        : `${chalk.green('✓')} Updated`;
      console.log(`  ${status} ${skillDisplayName(skill, labels)}`);
    }
    if (unitResult.status === 'removed') {
      for (const skill of unit?.deleted ?? []) {
        console.log(
          `  ${chalk.green('✓')} Removed ${skillDisplayName(skill, labels)}`,
        );
      }
    }
    if ((unit?.survivors.length ?? 0) + (unit?.deleted.length ?? 0) > 0) {
      return;
    }
  }

  renderSkillUpdateResult(
    unitResult,
    unit ? unitSourceDisplayName(unit) : unitResult.id,
  );
}

function skillDetails({
  name,
  subpath,
  scope,
  source,
}: SkillUpdateSkillImpact) {
  return { name, subpath, scope, source };
}

function revisions(unit: SkillUpdateUnit) {
  return unit.nodes.flatMap((node) => {
    const to = unit.inspectedNodes.find(
      (entry) => entry.nodeId === node.id,
    )?.sha;
    const from = node.currentSha;
    if (!to || to === from) return [];
    const github = parseGitHubSource(node.remoteUrl);
    const compareUrl =
      github && [from, to].every((sha) => /^[a-f0-9]{40,64}$/.test(sha))
        ? `https://github.com/${github.owner}/${github.repo}/compare/${from}..${to}`
        : undefined;
    return [{ from, to, compareUrl }];
  });
}

function checkResult(unit: SkillUpdateUnit) {
  return {
    source: unitSourceDisplayName(unit),
    status: unit.outcome,
    blockedByOutOfScope: unit.blockedByOutOfScope,
    revisions: revisions(unit),
    changed: unit.survivors
      .filter((skill) => !skill.unchanged)
      .map(skillDetails),
    unchanged: unit.survivors
      .filter((skill) => skill.unchanged)
      .map(skillDetails),
    deleted: unit.deleted.map(skillDetails),
    available: (unit.available ?? []).map(skillDetails),
    error: unit.error,
  };
}

function renderCheck(result: ReturnType<typeof checkResult>) {
  console.log(terminalSafe(result.source));
  if (result.error) console.error(`  Failed: ${terminalSafe(result.error)}`);
  for (const { from, to, compareUrl } of result.revisions) {
    console.log(
      `  ${from.slice(0, 8)} → ${to.slice(0, 8)}${compareUrl ? `  ${compareUrl}` : ''}`,
    );
  }
  for (const [label, skills] of [
    ['Update available', result.changed],
    ['Unchanged', result.unchanged],
    ['Deleted upstream', result.deleted],
    ['New upstream', result.available],
  ] as const) {
    for (const skill of skills) {
      console.log(
        `  ${label}  ${terminalSafe(skill.subpath)} (${skill.scope})`,
      );
    }
  }
  if (result.blockedByOutOfScope)
    console.log('  Shared with another scope. Run with --scope all.');
}

const selectionArgs = {
  skills: restPositionals({ type: string, displayName: 'skills' }),
  scope: option({
    type: optional(string),
    long: 'scope',
    short: 's',
    description: 'Scope: project, user, or all',
  }),
};

export const skillCheckCmd = command({
  name: 'check',
  description: buildDescription(skillsCheckMeta),
  args: selectionArgs,
  handler: ({ skills, scope }) =>
    runSkillCommand('check', skills, scope, false),
});

export const skillUpdateCmd = command({
  name: 'update',
  description: buildDescription(skillsUpdateMeta),
  args: {
    ...selectionArgs,
    yes: flag({
      long: 'yes',
      short: 'y',
      description: 'Run without prompts (deleted-upstream skills are retained)',
    }),
  },
  handler: ({ skills, scope, yes }) =>
    runSkillCommand('update', skills, scope, yes),
});

async function runSkillCommand(
  action: 'check' | 'update',
  skills: string[],
  scope: string | undefined,
  yes: boolean,
) {
  try {
    const workspacePath = process.cwd();
    const jsonMode = isJsonMode();
    const progressiveOutput = Boolean(process.stdout.isTTY) && !jsonMode;
    const interactive =
      action === 'update' &&
      Boolean(process.stdout.isTTY && process.stdin.isTTY) &&
      !jsonMode &&
      !yes;
    let selectedScope = scope;

    // Validate explicit input before opening any UI.
    if (
      selectedScope !== undefined &&
      !['project', 'user', 'all'].includes(selectedScope)
    ) {
      throw new SkillUpdateUsageError(
        `Invalid scope '${selectedScope}'. Expected project, user, or all.`,
      );
    }

    if (!selectedScope && interactive) {
      const p = await import('@clack/prompts');
      const selected = await p.select({
        message: 'Update scope',
        options: [
          { value: 'project', label: 'Project' },
          { value: 'user', label: 'User' },
          { value: 'all', label: 'All' },
        ],
        initialValue: hasProjectSkillConfig(workspacePath) ? 'project' : 'user',
      });
      if (p.isCancel(selected)) {
        p.cancel('Skill update cancelled');
        return;
      }
      selectedScope = selected as string;
    }
    selectedScope ??= hasProjectSkillConfig(workspacePath) ? 'project' : 'user';
    const scopes = normalizeSkillUpdateScopes(selectedScope);

    if (!jsonMode && !progressiveOutput) {
      console.log('Checking for skill updates…');
    }
    const inventory = await buildSkillUpdateInventory(workspacePath, scopes);
    const unmatched = findUnmatchedSkillUpdateFilters(
      inventory,
      scopes,
      skills,
    );
    if (unmatched.length > 0) {
      throw new SkillUpdateUsageError(
        `No enabled installed skill matched: ${unmatched.join(', ')}`,
      );
    }
    const prepared = await prepareSkillUpdateFromInventory(
      {
        workspacePath,
        scopes,
        ...(skills.length > 0 && { filters: skills }),
        ...(progressiveOutput && {
          onUnitCheckStart: (unit) =>
            console.log(
              `Checking skills from source: ${terminalSafe(unitSourceDisplayName(unit))}`,
            ),
        }),
      },
      inventory,
    );

    if (action === 'check') {
      const results = prepared.plan.units.map(checkResult);
      const success = results.every((result) => result.status !== 'failed');
      const { skippedLocalSources } = inventory;
      if (jsonMode) {
        jsonOutput({
          success,
          command: 'skill check',
          data: { scopes, results, skippedLocalSources },
        });
      } else {
        for (const local of skippedLocalSources)
          console.log(`Skipped local source ${terminalSafe(local)}`);
        for (const result of results) renderCheck(result);
        if (!results.length) console.log('No remote skills to check.');
      }
      if (!success) process.exitCode = 1;
      return;
    }

    let decisions = resolveNonInteractiveSkillUpdateDecisions(prepared.plan);
    if (interactive) {
      decisions = {};
      const p = await import('@clack/prompts');
      for (const unit of prepared.plan.units) {
        if (unit.deleted.length === 0) continue;
        const displayName = terminalSafe(unitDisplayName(unit));
        if (unit.blockedByOutOfScope) {
          decisions[unit.id] = 'retain';
          p.log.warn(
            `${displayName} also backs deleted skills outside the selected scope. Local copies will be kept and this source will not be updated. Rerun with --scope all to review them together.`,
          );
          continue;
        }

        const removedEntries = unit.installations.filter((installation) =>
          unit.removedInstallationIds.includes(installation.id),
        );
        const heading =
          removedEntries.length > 0
            ? `The following installed plugin entries were deleted from ${displayName} upstream:`
            : `The following skills from ${displayName} appear to have been deleted upstream:`;
        const lines = unit.deleted.map(
          (skill) =>
            `  • ${terminalSafe(skill.pluginName)}:${terminalSafe(skill.subpath)} (${terminalSafe(skill.scope)})`,
        );
        p.log.warn(`${heading}\n${lines.join('\n')}`);
        const confirmed = await p.confirm({
          message:
            removedEntries.length > 0
              ? `Remove ${removedEntries.length} local plugin entr${removedEntries.length === 1 ? 'y' : 'ies'} and update the surviving skills? No keeps the local copies and skips every update from this source.`
              : `Remove ${unit.deleted.length} local skill cop${unit.deleted.length === 1 ? 'y' : 'ies'} and update the surviving skills? No keeps them and skips every update from this source.`,
          initialValue: false,
        });
        if (p.isCancel(confirmed)) {
          decisions[unit.id] = 'cancel';
          break;
        }
        decisions[unit.id] = confirmed ? 'remove' : 'retain';
      }
    }

    const planById = new Map<string, SkillUpdateUnit>();
    let found = 0;
    for (const unit of prepared.plan.units) {
      planById.set(unit.id, unit);
      if (progressiveOutput) {
        if (
          !unit.blockedByOutOfScope &&
          (!unit.deleted.length || decisions[unit.id] === 'remove')
        ) {
          found += unit.survivors.filter((skill) => !skill.unchanged).length;
        }
      }
    }
    const skillLabels = buildSkillDisplayLabels(prepared.plan.units);
    if (progressiveOutput) {
      for (const local of prepared.inventory.skippedLocalSources) {
        console.log(
          `${chalk.dim('–')} Skipped local source ${terminalSafe(local)}`,
        );
      }
      if (found > 0) {
        console.log(`Found ${found} skill update${found === 1 ? '' : 's'}.`);
        console.log();
      }
    }
    const sourceForResult = (unitResult: SkillUpdateUnitExecution): string => {
      const planned = planById.get(unitResult.id);
      return planned ? unitDisplayName(planned) : unitResult.id;
    };
    const result = await executePreparedSkillUpdate(
      prepared,
      decisions,
      workspacePath,
      {
        syncOptions: { yes },
        ...(progressiveOutput
          ? {
              onUnitApplyStart: (unit) =>
                renderSkillApplyStart(unit, skillLabels),
              onUnitResult: (unitResult) =>
                renderProgressiveSkillUpdateResult(
                  unitResult,
                  planById.get(unitResult.id),
                  skillLabels,
                ),
            }
          : {}),
      },
    );
    const summary = skillUpdateSummary(result);
    const results = progressiveOutput
      ? []
      : result.units.map((unitResult) => ({
          ...unitResult,
          source: sourceForResult(unitResult),
          available:
            planById.get(unitResult.id)?.available?.map(skillDetails) ?? [],
        }));

    if (jsonMode) {
      jsonOutput({
        success: result.success,
        command: 'skill update',
        data: {
          scopes,
          results,
          syncedScopes: result.syncedScopes,
          skippedLocalSources: prepared.inventory.skippedLocalSources,
          summary,
        },
      });
    } else {
      if (!progressiveOutput) {
        for (const local of prepared.inventory.skippedLocalSources) {
          console.log(
            `${chalk.dim('–')} Skipped local source ${terminalSafe(local)}`,
          );
        }
      }
      if (!progressiveOutput) {
        for (const unitResult of results) {
          renderSkillUpdateResult(unitResult, unitResult.source);
        }
      }
      for (const unit of prepared.plan.units) {
        for (const skill of unit.available ?? []) {
          console.log(
            `+ New upstream: ${skillDisplayName(skill, skillLabels)} from ${terminalSafe(skill.source)}`,
          );
        }
      }
      if (result.units.length === 0) console.log('No skill updates found.');
      else if (result.success) {
        console.log(
          `Done: ${summary.updated} updated, ${summary.unchanged ? `${summary.unchanged} unchanged, ` : ''}${summary.removed} removed, ${summary.retained} retained, ${summary.skipped} skipped.`,
        );
      }
    }

    const exitCode = skillUpdateExitCode(result);
    if (exitCode !== 0) process.exit(exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const exitCode = error instanceof SkillUpdateUsageError ? 2 : 1;
    if (isJsonMode()) {
      jsonOutput({
        success: false,
        command: `skill ${action}`,
        error: message,
      });
    } else {
      console.error(`Error: ${terminalSafe(message)}`);
    }
    process.exit(exitCode);
  }
}
