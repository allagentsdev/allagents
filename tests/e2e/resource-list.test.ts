import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('resource list sees project resources before initialization and preserves skill list JSON', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allagents-inventory-'));
  try {
    const cwd = join(root, 'project');
    const home = join(root, 'home');
    const skill = join(cwd, '.claude', 'skills', 'notes');
    await mkdir(skill, { recursive: true });
    await mkdir(home);
    await writeFile(join(skill, 'SKILL.md'), '---\nname: notes\ndescription: notes\n---\n');
    await writeFile(join(cwd, 'AGENTS.md'), 'Keep notes.');
    const cli = join(import.meta.dir, '../../src/cli/index.ts');
    const run = (...args: string[]) => Bun.spawnSync(['bun', cli, '--json', ...args], {
      cwd, env: { ...process.env, HOME: home, USERPROFILE: home, ALLAGENTS_TEST_HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      stdout: 'pipe', stderr: 'pipe',
    });
    const project = run('resource', 'list');
    expect(project.exitCode).toBe(0);
    expect(JSON.parse(project.stdout.toString()).data.resources).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'notes', resourceKind: 'skill', path: skill, trackingStatus: 'untracked' }),
      expect.objectContaining({ resourceKind: 'instruction', path: join(cwd, 'AGENTS.md'), trackingStatus: 'untracked' }),
    ]));
    const user = run('resource', 'list', '--scope', 'user');
    expect(JSON.parse(user.stdout.toString()).data.resources).toEqual([]);
    expect(await readdir(home)).toEqual([]);
    expect((await readdir(cwd)).sort()).toEqual(['.claude', 'AGENTS.md']);
    const invalid = run('resource', 'list', '--scope', 'user', '--profile', 'one');
    expect(invalid.exitCode).toBeGreaterThan(0);
    expect(JSON.parse(invalid.stdout.toString()).success).toBe(false);
    const legacy = run('skill', 'list', '--scope', 'project');
    expect(JSON.parse(legacy.stdout.toString()).data).toEqual({ scope: 'project', skills: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
