import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectPluginComponents } from '../../../src/core/plugin-counts.js';
import { PORTABLE_PLUGIN_SCHEMA } from '../../../src/core/portable-plugin.js';

async function countPluginComponents(...args: Parameters<typeof inspectPluginComponents>) {
  return (await inspectPluginComponents(...args)).counts;
}

describe('plugin component counts', () => {
  let dir: string;
  let root: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'allagents-counts-'));
    root = join(dir, 'tools');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(path: string, data: string | object = '') {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, typeof data === 'string' ? data : JSON.stringify(data));
  }

  test('counts selected definitions once, using manifest paths and workspace filters', async () => {
    await file('plugin.json', {
      commands: ['custom', 'custom/build.md'],
      hooks: { SessionStart: [{ hooks: [{ command: 'one' }, { command: 'two' }] }], Stop: [{}] },
    });
    await file('commands/ignored.md');
    await file('custom/build.md');
    await file('custom/disabled.md');
    await file('custom/nested/ignored.md');
    await file('agents/review.md');
    await file('agents/example.txt');
    await file('skills/team/test/SKILL.md');
    await file('skills/other/test/SKILL.md');
    await file('.mcp.json', { mcpServers: { a: { command: 'a' }, b: { command: 'b' } } });
    const plugin = {
      source: root,
      skills: ['team/test'],
      exclude: ['custom/disabled.md'],
      mcpServers: { exclude: ['b'] },
    };
    expect(await countPluginComponents(root, plugin)).toEqual({
      commands: 1, agents: 1, skills: 1, hooks: 2, mcpServers: 1,
    });
  });

  test('uses legacy skill selection only before migration and honors marketplace MCP declarations', async () => {
    await file('skills/a/SKILL.md');
    await file('skills/b/SKILL.md');
    const entry = { name: 'catalogue', source: './tools', description: 'Tools', mcpServers: { docs: { command: 'docs' } } };
    const config = { disabledSkills: ['catalogue:b'] };
    expect(await countPluginComponents(root, 'catalogue@market', entry, config)).toEqual({ skills: 1, mcpServers: 1 });
    expect(await countPluginComponents(root, 'catalogue@market', entry, { ...config, version: 2 })).toEqual({ skills: 2, mcpServers: 1 });
  });

  test('includes GitHub assistant overlays while honoring hook and path exclusions', async () => {
    await file('skills/normal/SKILL.md');
    await file('.github/skills/extra/SKILL.md');
    await file('.github/agents/support.agent.md');
    await file('.github/hooks/unrelated.json', { unrelated: true });
    await file('.github/hooks/start.json', { hooks: { sessionStart: [{ type: 'command' }] } });
    await file('hooks.json', { disableAllHooks: true, hooks: { Stop: [{}] } });
    expect(await countPluginComponents(root, root)).toEqual({ agents: 1, skills: 2, hooks: 1 });
    expect(await countPluginComponents(root, { source: root, hooks: false, exclude: ['.github/agents'] })).toEqual({ skills: 2 });
    expect(await countPluginComponents(root, { source: root, exclude: ['.github'] })).toEqual({ skills: 1 });
  });

  test('counts only portable skills and MCP servers for portable manifests', async () => {
    await file('plugin.json', { $schema: PORTABLE_PLUGIN_SCHEMA, name: 'tools' });
    await file('skills/one/SKILL.md', '---\nname: one\ndescription: First\n---\n');
    await file('skills/invalid/SKILL.md');
    await file('mcp.json', { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { docs: { type: 'stdio', command: 'node', args: [] } } });
    await file('agents/ignored.md');
    await file('.github/agents/ignored.md');
    expect(await countPluginComponents(root, root)).toEqual({ skills: 1, mcpServers: 1 });
  });

  test('skill-only roots ignore unrelated configuration and supporting resources', async () => {
    await file('SKILL.md');
    await file('commands/tool.md');
    await file('.mcp.json', 'malformed');
    expect(await countPluginComponents(root, { source: root, skillOnly: true })).toEqual({ skills: 1 });
  });

  test('does not follow command sources outside the plugin', async () => {
    await file('../outside.md');
    await file('plugin.json', { commands: 'command.md' });
    await symlink(join(dir, 'outside.md'), join(root, 'command.md'));
    await expect(countPluginComponents(root, root)).rejects.toThrow('outside the plugin root');
  });
});
