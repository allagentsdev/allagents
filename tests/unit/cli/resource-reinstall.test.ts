import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyResourceReinstall, previewResourceReinstall } from '../../../src/cli/resource-reinstall.js';
import { listResources } from '../../../src/core/resource-inventory.js';

let fixture: string;
let root: string;
let source: string;
let installed: string;

beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), 'reinstall-test-'));
  root = join(fixture, 'project');
  source = join(fixture, 'source', 'skills', 'review');
  installed = join(root, '.claude', 'skills', 'review');
  for (const dir of [source, installed]) await mkdir(dir, { recursive: true });
  await writeFile(join(source, 'SKILL.md'), '---\nname: review\ndescription: Review\n---\nupstream');
  await writeFile(join(installed, 'SKILL.md'), 'my version');
  await writeFile(join(installed, 'extra'), 'local only');
});
afterEach(async () => { await rm(fixture, { force: true, recursive: true }); });

async function preview() {
  const [resource] = await listResources({ scope: 'project', root });
  if (!resource) throw new Error('missing test fixture');
  return previewResourceReinstall(root, resource, join(fixture, 'source'));
}

test('preview is read-only and confirmed reinstall tracks only the selected skill', async () => {
  const plan = await preview();
  expect(plan.differences).toEqual(['Replace SKILL.md', 'Remove extra']);
  expect(await stat(join(root, '.allagents')).catch(() => null)).toBeNull();
  await applyResourceReinstall(plan);
  expect(await readFile(join(installed, 'SKILL.md'), 'utf8')).toContain('upstream');
  expect(await stat(join(installed, 'extra')).catch(() => null)).toBeNull();
  expect((await listResources({ scope: 'project', root }))[0]?.trackingStatus).toBe('tracked');
  expect(await readFile(join(root, '.allagents/workspace.yaml'), 'utf8')).toContain(source);
});

test('rejects an obsolete preview while retaining user edits', async () => {
  const plan = await preview();
  await writeFile(join(installed, 'extra'), 'new edits');
  await expect(applyResourceReinstall(plan)).rejects.toThrow('changed');
  expect(await readFile(join(installed, 'extra'), 'utf8')).toBe('new edits');
  expect(await stat(join(root, '.allagents/workspace.yaml')).catch(() => null)).toBeNull();
});

test('replacing a client link retains the original external skill', async () => {
  const external = join(fixture, 'external');
  await mkdir(external);
  await writeFile(join(external, 'SKILL.md'), 'external skill');
  await rm(installed, { recursive: true });
  await symlink(external, installed, 'dir');
  const plan = await preview();
  expect(plan.differences.some(change => change.includes(external))).toBe(true);
  await applyResourceReinstall(plan);
  expect(await readFile(join(external, 'SKILL.md'), 'utf8')).toBe('external skill');
  expect(await readFile(join(installed, 'SKILL.md'), 'utf8')).toContain('upstream');
});

test('reinstall a shared canonical skill once and preserve the foreign lock', async () => {
  const canonical = join(root, '.agents/skills/review');
  await mkdir(canonical, { recursive: true });
  await writeFile(join(canonical, 'SKILL.md'), 'already shared');
  await rm(installed, { recursive: true });
  await symlink(canonical, installed, 'dir');
  const lock = '{"version": 2, "skills": {"review":{"sourceType":"github","source":"owner/repo"}}}\n';
  await writeFile(join(root, 'skills-lock.json'), lock);
  const plan = await preview();
  expect(plan.destinations.sort()).toEqual([canonical, installed].sort());
  await applyResourceReinstall(plan);
  const inventory = await listResources({ scope: 'project', root });
  expect(inventory).toHaveLength(1);
  expect(inventory[0]?.trackingStatus).toBe('tracked');
  expect(await readFile(join(root, 'skills-lock.json'), 'utf8')).toBe(lock);
  expect(await readFile(join(installed, 'SKILL.md'), 'utf8')).toContain('upstream');
});

test('adopting one independent copy leaves the same-name sibling untracked', async () => {
  const sibling = join(root, '.cursor/skills/review');
  await mkdir(sibling, { recursive: true });
  await writeFile(join(sibling, 'SKILL.md'), 'separate');
  const resource = (await listResources({ scope: 'project', root })).find(item => item.path === installed);
  if (!resource) throw new Error('missing selected test fixture');
  await applyResourceReinstall(await previewResourceReinstall(root, resource, source));
  expect(await readFile(join(sibling, 'SKILL.md'), 'utf8')).toBe('separate');
  const rows = await listResources({ scope: 'project', root });
  expect(rows.find(row => row.path === installed)?.trackingStatus).toBe('tracked');
  const second = rows.find(row => row.path === sibling);
  expect(second?.trackingStatus).toBe('untracked');
  if (!second) throw new Error('missing sibling');
  await applyResourceReinstall(await previewResourceReinstall(root, second, source));
  expect((await listResources({ scope: 'project', root })).map(row => row.trackingStatus)).toEqual(['tracked', 'tracked']);
  const yaml = await readFile(join(root, '.allagents/workspace.yaml'), 'utf8');
  expect(yaml.match(/source:/g)).toHaveLength(1);
  expect(yaml).toContain('cursor');
  expect(yaml).toContain('claude');
});
