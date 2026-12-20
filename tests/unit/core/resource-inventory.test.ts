import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { listResources } from '../../../src/core/resource-inventory.js';
import { createProfileState } from '../../../src/core/profile/state.js';

describe('installed resource inventory', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'allagents-inventory-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  async function file(relative: string, content = 'fixture') {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
  }

  test('groups linked skills, preserves independent copies, and limits lock hints to the canonical install', async () => {
    await file('.agents/skills/review/SKILL.md');
    await file('.codex/skills/review/SKILL.md');
    await mkdir(join(root, '.claude/skills'), { recursive: true });
    await symlink('../../.agents/skills/review', join(root, '.claude/skills/review'), 'dir');
    const lock = JSON.stringify({ skills: { review: {
      source: 'owner/skills', sourceType: 'gitlab', sourceUrl: 'https://gitlab.com/owner/skills.git',
      ref: 'release', skillPath: 'skills/review/SKILL.md',
    } } });
    await file('skills-lock.json', lock);
    const rows = await listResources({ root, scope: 'project', clients: ['universal', 'claude', 'codex'] });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      resourceKind: 'skill', trackingStatus: 'untracked', name: 'review',
      clients: ['universal', 'claude'], source: 'https://gitlab.com/owner/skills.git#ref=release&subdir=skills%2Freview',
    });
    expect(rows[0]?.aliases.map(({ path }) => path)).toEqual([
      join(root, '.agents/skills/review'), join(root, '.claude/skills/review'),
    ]);
    expect(rows[1]).toMatchObject({ clients: ['codex'], trackingStatus: 'untracked' });
    expect(rows[1]?.source).toBeUndefined();
    expect(await readFile(join(root, 'skills-lock.json'), 'utf8')).toBe(lock);
    expect(await Bun.file(join(root, '.allagents/sync-state.json')).exists()).toBe(false);
  });

  test('checks the upstream v2 folder digest only for the canonical skill and aliases', async () => {
    const dir = '.agents/skills/review';
    await file(`${dir}/SKILL.md`, 'fixture\r\n');
    await file(`${dir}/Z`, 'ok');
    await file(`${dir}/bin/data`, '\0\r\n');
    await file(`${dir}/metadata.json`);
    await file(`${dir}/.git/config`);
    await file(`${dir}/bin/__pycache__/ignore`);
    await file('.codex/skills/review/SKILL.md');
    await mkdir(join(root, '.claude/skills'), { recursive: true });
    await symlink('../../.agents/skills/review', join(root, '.claude/skills/review'), 'dir');
    await symlink('Z', join(root, dir, 'alias'));
    await symlink('..', join(root, dir, 'bin/loop'), 'dir');
    await symlink('../../../skills-lock.json', join(root, dir, 'outside'));
    const commit = 'a'.repeat(40);
    const lock = JSON.stringify({ version: 2, skills: {
      malformed: { sourceType: { toString: null } },
      review: {
      source: 'owner/repo', sourceType: 'github', commit, skillName: 'original',
      installMode: 'copy', via: '@org/package',
      // Reference vectors from vercel-labs/skills hashSkillFiles, 97dc068.
      computedHash: '8417ac1f79d15b298b688aeeb9075ccea8b0c4d882942fd7bd000578208bc66f',
    } } });
    await file('skills-lock.json', lock);
    const inspect = () => listResources({ root, scope: 'project', clients: ['claude', 'universal', 'codex'] });
    const rows = await inspect();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      clients: ['claude', 'universal'], trackingStatus: 'untracked', commit, skillName: 'original',
      installMode: 'copy', via: '@org/package', locallyModified: false,
    });
    expect(rows[1]?.clients).toEqual(['codex']);
    for (const key of ['source', 'commit', 'skillName', 'installMode', 'via', 'locallyModified'])
      expect(rows[1]).not.toHaveProperty(key);
    await file(`${dir}/bin/data`, '\0\n');
    expect((await inspect())[0]?.locallyModified).toBe(true);
    expect(await readFile(join(root, 'skills-lock.json'), 'utf8')).toBe(lock);
  });

  test('matches a linked skill in a shared skills directory even with a missing lock entry', async () => {
    await file('shared/original/SKILL.md', 'fixture\n');
    await mkdir(join(root, '.agents'));
    await symlink('../shared', join(root, '.agents/skills'), 'dir');
    await symlink('original', join(root, 'shared/review'), 'dir');
    await file('skills-lock.json', JSON.stringify({ version: 2, skills: {
      missing: { source: 'owner/missing' },
      review: {
        source: 'owner/repo',
        computedHash: 'bb87643961f1a0508765aad0d4765ab5aac860b43bb4343bd0bfcdcee3c87dfe',
      },
    } }));
    const rows = await listResources({ root, scope: 'project', clients: ['universal'] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: 'owner/repo', locallyModified: false, trackingStatus: 'untracked' });
  });

  test('honors skill-file scope and leaves unverified states absent', async () => {
    const path = '.agents/skills/review/SKILL.md';
    await file(path, 'fixture\n');
    await file('.agents/skills/review/extra');
    const hash = 'bb87643961f1a0508765aad0d4765ab5aac860b43bb4343bd0bfcdcee3c87dfe';
    async function inspect(computedHash: string, computedHashScope: string, version = 2) {
      await file('skills-lock.json', JSON.stringify({ version, skills: { review: {
        source: 'owner/repo', computedHash, computedHashScope, via: '.', installMode: 'unknown',
        commit: 'main', skillName: 'bad\x1b[31m',
      } } }));
      return (await listResources({ root, scope: 'project', clients: ['universal'] }))[0];
    }
    const row = await inspect(hash, 'skill-file');
    expect(row).toMatchObject({ locallyModified: false, via: '.' });
    for (const key of ['installMode', 'commit', 'skillName']) expect(row).not.toHaveProperty(key);
    await file(path, 'changed');
    expect((await inspect(hash, 'skill-file'))?.locallyModified).toBe(true);
    expect(await inspect('', 'skill-file')).not.toHaveProperty('locallyModified');
    expect(await inspect('bad', 'skill-file')).not.toHaveProperty('locallyModified');
    expect(await inspect(hash, 'unknown')).not.toHaveProperty('locallyModified');
    expect(await inspect(hash, 'skill-file', 1)).not.toHaveProperty('locallyModified');
  });

  test('ignores malformed locks, credentialed sources and unsafe skill paths', async () => {
    await file('.agents/skills/review/SKILL.md');
    const inspect = () => listResources({ root, scope: 'project', clients: ['universal'] });
    const baseline = await inspect();
    await file('skills-lock.json', '{');
    expect(await inspect()).toEqual(baseline);
    await file('skills-lock.json', JSON.stringify({ version: 2, skills: {
      review: { sourceUrl: 'https://user:secret@example.com/repo.git', commit: 'a'.repeat(40) },
      '../skills/review': { source: 'owner/repo' },
    } }));
    expect(await inspect()).toEqual(baseline);
  });

  test('matches exact paths and consumes each owned hook group once', async () => {
    const managed = { hooks: [{ type: 'command', command: 'echo managed' }] };
    const state = JSON.stringify({
      version: 1,
      files: { copilot: ['.github/hooks/allagents.json', '.github/skills/'], codex: ['.codex/skills/owned/', '.codex/hooks.json'] },
      codexHooks: { hooks: { Stop: [managed] } },
    });
    await file('.allagents/sync-state.json', state);
    await file('.codex/hooks.json', JSON.stringify({ hooks: { Stop: [managed, managed] } }));
    for (const path of ['AGENTS.md', '.github/hooks/allagents.json', '.github/hooks/user.json',
      '.github/skills/local/SKILL.md', '.codex/skills/owned/SKILL.md']) await file(path);
    const rows = await listResources({ root, scope: 'project', clients: ['codex', 'copilot'] });
    expect(Object.fromEntries(rows.map((row) => [row.name, row.trackingStatus]))).toEqual({
      'AGENTS.md': 'untracked', 'allagents.json': 'tracked', 'user.json': 'untracked',
      local: 'untracked', owned: 'tracked', 'Stop[0]': 'tracked', 'Stop[1]': 'untracked',
    });
    expect(await readFile(join(root, '.allagents/sync-state.json'), 'utf8')).toBe(state);
  });

  test('limits user discovery to user destinations for the selected clients', async () => {
    await file('.github/hooks/project-only.json');
    await file('.copilot/hooks/user-hook.json');
    await file('.copilot/hooks/notes.txt');
    await file('.copilot/instructions/backend/db.instructions.md');
    await file('.claude/CLAUDE.md');
    await file('.codex/AGENTS.md');
    const rows = await listResources({ root, scope: 'user', clients: ['copilot', 'claude', 'codex'] });
    expect(rows.map((row) => [row.name, row.scope])).toEqual([
      ['user-hook.json', 'user'], ['AGENTS.md', 'user'], ['CLAUDE.md', 'user'], ['db.instructions.md', 'user'],
    ]);
  });

  test('preserves user-added hook groups in a modified profile settings file', async () => {
    const profilePath = '.allagents/profiles/work';
    const original = JSON.stringify({ hooks: { Stop: [{ hooks: [] }] } });
    const settingsPath = await file(`${profilePath}/clients/claude/config/settings.json`, original);
    const state = createProfileState({ profile: 'work', clients: ['claude'], declaration: {},
      operation: { id: 'test', kind: 'install', startedAt: new Date().toISOString() } });
    state.resources = [{ kind: 'settings', client: 'claude', identity: settingsPath, key: 'settings',
      path: settingsPath, ownership: 'managed', transition: 'installed', cleanup: 'file',
      fingerprint: new Bun.CryptoHasher('sha256').update(original).digest('hex') }];
    await file(`${profilePath}/state.json`, JSON.stringify(state));
    const options = { root: join(root, profilePath), scope: 'profile' as const };
    expect((await listResources(options))[0]?.trackingStatus).toBe('tracked');
    await writeFile(settingsPath, JSON.stringify({ hooks: { Stop: [{ hooks: [] }, { user: true }] } }));
    expect((await listResources(options)).map((row) => row.trackingStatus)).toEqual(['untracked', 'untracked']);
  });

  test('uses profile client roots and managed file records while preserving referenced files', async () => {
    const profilePath = '.allagents/profiles/work';
    const clientPath = `${profilePath}/clients/codex/home`;
    const owned = await file(`${clientPath}/skills/owned/SKILL.md`);
    const external = await file(`${clientPath}/AGENTS.md`);
    await file('.codex/skills/outside/SKILL.md');
    const state = createProfileState({ profile: 'work', clients: ['codex'], declaration: {},
      operation: { id: 'test', kind: 'install', startedAt: new Date().toISOString() } });
    state.resources = [
      { key: 'skill', kind: 'file', client: 'codex', identity: owned, path: owned, ownership: 'managed', transition: 'installed', cleanup: 'file' },
      { key: 'instructions', kind: 'file', client: 'codex', identity: external, path: external, ownership: 'referenced', transition: 'referenced', cleanup: 'none' },
    ];
    await file(`${profilePath}/state.json`, JSON.stringify(state));
    const rows = await listResources({ root: join(root, profilePath), scope: 'profile' });
    expect(rows.map(({ name, trackingStatus }) => [name, trackingStatus])).toEqual([
      ['AGENTS.md', 'untracked'], ['owned', 'tracked'],
    ]);
  });

  test('skill and instruction discovery stay independent of malformed hook settings', async () => {
    await file('.claude/skills/work/SKILL.md');
    await file('CLAUDE.md');
    await file('.claude/settings.json', '{');
    const options = { root, scope: 'project', clients: ['claude'] } as const;
    expect((await listResources({ ...options, resourceKind: 'skill' })).map(row => row.name)).toEqual(['work']);
    expect((await listResources({ ...options, resourceKind: 'instruction' })).map(row => row.name)).toEqual(['CLAUDE.md']);
    await expect(listResources(options)).rejects.toThrow('invalid JSON');
  });

  test('malformed ownership fails closed even when client destinations exist', async () => {
    await file('.allagents/sync-state.json', '{');
    await file('.claude/skills/local/SKILL.md');
    await expect(listResources({ root, scope: 'user', clients: ['claude'] })).rejects.toThrow('ownership state');
  });
});
