import { expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cancelled = Symbol('cancelled');
const choices: (string | symbol)[] = [];
const menus: string[][] = [];
const errors: string[] = [];
const prompts: string[] = [];
mock.module('@clack/prompts', () => ({
  select: async (request: { message: string; options: { label: string; value: unknown }[] }) => {
    prompts.push(request.message);
    menus.push(request.options.map((item) => item.label));
    const next = choices.shift();
    if (next === cancelled) return cancelled;
    const choice = request.options.find((item) => item.label === next);
    if (!choice) throw new Error(`Missing choice ${String(next)} in ${request.message}`);
    return choice.value;
  },
  isCancel: (value: unknown) => value === cancelled,
  text: async () => cancelled,
  note: (message: string, title: string) => {
    if (title === 'Error') errors.push(message);
  },
  log: { warn: (error: string) => errors.push(error), error: (error: string) => errors.push(error) },
}));
const { runSkills } = await import('../../../src/cli/tui/actions/skills.js');

test('Back and Ctrl+C preserve the selected scope and cancel before writes', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'allagents-tui-resources-'));
  const home = join(fixture, 'home');
  const project = join(fixture, 'project');
  const originalHome = process.env.ALLAGENTS_TEST_HOME;
  const originalCwd = process.cwd();
  try {
    process.env.ALLAGENTS_TEST_HOME = home;
    await mkdir(home);
    const skill = join(project, '.agents', 'skills', 'sample');
    await mkdir(skill, { recursive: true });
    const userSkill = join(home, '.agents/skills/home-skill');
    await mkdir(userSkill, { recursive: true });
    await writeFile(join(userSkill, 'SKILL.md'), 'User skill');
    const instructions = '# Project instructions\n';
    const skillContents = '---\nname: sample\ndescription: fixture\n---\n';
    await writeFile(join(project, 'AGENTS.md'), instructions);
    await writeFile(join(skill, 'SKILL.md'), skillContents);
    process.chdir(project);
    choices.push('home-skill · untracked', 'Back', 'sample · untracked',
      'Reinstall with AllAgents', cancelled, cancelled);
    await runSkills({
      hasWorkspace: false, workspacePath: null, hasUserConfig: false,
      projectPluginCount: 0, userPluginCount: 0, needsSync: false, marketplaceCount: 0,
    });
    expect(errors).toEqual([]);
    expect(choices).toEqual([]);
    expect(menus[0]).toEqual(['sample · untracked', 'home-skill · untracked', 'Browse marketplace skills...', 'Search online...', 'Back']);
    expect(prompts[1]).toEqual('home-skill (User)');
    expect(menus[1]).toEqual(['Reinstall with AllAgents', 'Back']);
    expect(prompts.slice(-3)).toEqual(['sample (Project)', 'sample (Project)', 'Skills']);
    expect(await readFile(join(project, 'AGENTS.md'), 'utf8')).toBe(instructions);
    expect(await readFile(join(skill, 'SKILL.md'), 'utf8')).toBe(skillContents);
  } finally {
    process.chdir(originalCwd);
    if (originalHome === undefined) delete process.env.ALLAGENTS_TEST_HOME;
    else process.env.ALLAGENTS_TEST_HOME = originalHome;
    await rm(fixture, { recursive: true, force: true });
  }
});
