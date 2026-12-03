import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listResources } from '../../src/core/resource-inventory.js';
import { applyResourceReinstall, previewResourceReinstall } from '../../src/cli/resource-reinstall.js';

test('updating an adopted skill preserves commands added independently by the user', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'allagents-adopt-update-'));
  try {
    const home = join(fixture, 'home');
    const project = join(fixture, 'project');
    const installed = join(project, '.claude/skills/review');
    const command = join(project, '.claude/commands/review.md');
    const source = join(fixture, 'source/review');
    for (const dir of [home, installed, source, join(project, '.claude/commands')]) {
      await mkdir(dir, { recursive: true });
    }
    const instructions = '---\nname: review\ndescription: Review changes\n---\n';
    await writeFile(join(installed, 'SKILL.md'), 'local');
    await writeFile(join(source, 'SKILL.md'), instructions);
    await writeFile(command, 'User-authored command');
    const [skill] = await listResources({ root: project, scope: 'project' });
    if (!skill) throw new Error('Missing test skill');
    await applyResourceReinstall(await previewResourceReinstall(project, skill, source));

    await mkdir(join(source, 'commands'));
    await writeFile(join(source, 'commands/review.md'), 'Upstream command');
    await writeFile(join(source, 'SKILL.md'), instructions + 'Updated');
    const update = Bun.spawnSync([
      process.execPath, join(import.meta.dir, '../../src/cli/index.ts'), 'update', '--scope', 'project',
    ], {
      cwd: project,
      env: { ...process.env, HOME: home, USERPROFILE: home, ALLAGENTS_TEST_HOME: home },
    });
    expect(update.exitCode, update.stderr.toString()).toBe(0);
    expect(await readFile(join(installed, 'SKILL.md'), 'utf8')).toBe(instructions + 'Updated');
    expect(await readFile(command, 'utf8')).toBe('User-authored command');
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, 30_000);
