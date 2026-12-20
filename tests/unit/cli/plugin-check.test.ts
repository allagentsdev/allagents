import { gitFixtureEnv } from '../../helpers/env.js';
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('plugin check distinguishes changed, current, native and local sources before applying a shorthand update', () => {
  const root = mkdtempSync(join(tmpdir(), 'allagents-plugin-check-'));
  try {
    const project = join(root, 'project');
    const home = join(root, 'home');
    const upstream = join(root, 'upstream');
    const cache = join(home, '.allagents/plugins/marketplaces/owner-demo');
    const global = join(root, 'gitconfig');
    const env = {
      ...gitFixtureEnv(), HOME: home, USERPROFILE: home, ALLAGENTS_TEST_HOME: home,
      GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    };
    function run(cwd: string, ...args: string[]) {
      const result = Bun.spawnSync(args, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
      return result.stdout.toString().trim();
    }
    const cli = join(import.meta.dir, '../../../src/cli/index.ts');
    mkdirSync(join(project, '.allagents'), { recursive: true });
    mkdirSync(join(home, '.allagents'), { recursive: true });
    mkdirSync(upstream);
    writeFileSync(global, `[url "file://${upstream}"]\n  insteadOf = https://github.com/owner/demo.git\n`);
    writeFileSync(join(project, '.allagents/workspace.yaml'), 'version: 2\nrepositories: []\nclients: [codex]\nplugins: [owner/demo, ./local]\n');
    writeFileSync(join(home, '.allagents/workspace.yaml'), 'version: 2\nrepositories: []\nclients: [pi]\nplugins: [{source: "npm:demo", install: native}]\n');
    run(upstream, 'git', 'init', '-b', 'main');
    run(upstream, 'git', 'config', '--local', 'user.name', 'Fixture');
    run(upstream, 'git', 'config', '--local', 'user.email', 'test@example.invalid');
    mkdirSync(join(upstream, 'skills/review'), { recursive: true });
    writeFileSync(join(upstream, 'skills/review/SKILL.md'), '---\nname: review\ndescription: Review\n---\n');
    writeFileSync(join(upstream, 'plugin.json'), '{"name":"demo","version":"1.0.0"}');
    for (const directory of ['plugins', 'extensions']) {
      mkdirSync(join(upstream, directory, 'tools'), { recursive: true });
      writeFileSync(join(upstream, directory, 'tools/plugin.json'), '{"name":"tools"}');
    }
    run(upstream, 'git', 'add', '.');
    run(upstream, 'git', 'commit', '-m', 'initial');
    run(root, 'git', 'clone', 'https://github.com/owner/demo.git', cache);
    const catalog = join(home, '.allagents/plugins/marketplaces/catalog');
    run(root, 'git', 'clone', 'https://github.com/owner/demo.git', catalog);
    writeFileSync(join(project, '.allagents/marketplaces.json'), JSON.stringify({
      version: 1,
      marketplaces: {
        catalog: { name: 'catalog', path: catalog, source: { type: 'github', location: 'owner/demo' } },
      },
    }));
    const current = run(cache, 'git', 'rev-parse', 'HEAD');
    const index = readFileSync(join(cache, '.git/index'));
    const first = JSON.parse(run(project, process.execPath, cli, '--json', 'plugin', 'check', 'owner/demo'));
    expect(first.data.results).toMatchObject([{ status: 'up-to-date', currentSha: current }]);
    writeFileSync(join(upstream, 'plugin.json'), '{"name":"demo","version":"1.1.0"}');
    run(upstream, 'git', 'commit', '-am', 'advance');
    const next = run(upstream, 'git', 'rev-parse', 'HEAD');
    const all = JSON.parse(run(project, process.execPath, cli, '--json', 'plugin', 'check', '--scope', 'all'));
    expect(all.data.results).toMatchObject([
      { status: 'available', currentSha: current, upstreamSha: next, compareUrl: `https://github.com/owner/demo/compare/${current}..${next}` },
      { status: 'local' },
      { status: 'unknown', native: true, scope: 'user' },
    ]);
    expect(run(cache, 'git', 'rev-parse', 'HEAD')).toBe(current);
    expect(readFileSync(join(cache, '.git/index'))).toEqual(index);
    expect(existsSync(join(cache, '.git/FETCH_HEAD'))).toBe(false);
    const list = () => JSON.parse(run(project, process.execPath, cli, '--json', 'plugin', 'list')).data.plugins.find((row: {spec: string}) => row.spec === 'owner/demo');
    expect(list()).toMatchObject({ revision: current, version: '1.0.0', components: { skills: 1 } });
    expect(existsSync(join(project, '.allagents/sync-state.json'))).toBe(false);
    writeFileSync(join(project, '.allagents/workspace.yaml'),
      'version: 2\nrepositories: []\nclients: [codex]\nplugins: [tools@https://github.com/owner/demo, tools@owner/demo/extensions]\n');
    const directoryChecks = JSON.parse(run(project, process.execPath, cli, '--json', 'plugin', 'check'));
    for (const result of directoryChecks.data.results) {
      expect(result).toMatchObject({ status: 'available', compareUrl: all.data.results[0].compareUrl });
    }
    expect(directoryChecks.data.results).toHaveLength(2);
    expect(existsSync(join(catalog, '.git/FETCH_HEAD'))).toBe(false);
    writeFileSync(join(project, '.allagents/workspace.yaml'), 'version: 2\nrepositories: []\nclients: [codex]\nplugins: [owner/demo]\n');
    function expectBlocked(reason: string) {
      const result = Bun.spawnSync([process.execPath, cli, '--json', 'plugin', 'update'], {
        cwd: project, env, stdout: 'pipe', stderr: 'pipe',
      });
      expect(result.exitCode, result.stdout.toString()).toBe(1);
      const payload = JSON.parse(result.stdout.toString());
      expect(payload.data.results[0]).toMatchObject({ success: false, action: 'failed' });
      expect(payload.data.results[0].error).toContain(reason);
      expect(payload.data.syncResults).toBeUndefined();
      expect(run(cache, 'git', 'rev-parse', 'HEAD')).toBe(current);
      expect(existsSync(join(project, '.codex/skills/review/SKILL.md'))).toBe(false);
    }
    run(cache, 'git', 'remote', 'set-url', 'origin', 'https://github.com/other/repo.git');
    expectBlocked('origin-mismatch');
    run(cache, 'git', 'remote', 'set-url', 'origin', 'https://github.com/owner/demo.git');
    run(cache, 'git', 'switch', '-c', 'other');
    expectBlocked('ref-mismatch');
    run(cache, 'git', 'switch', 'main');
    writeFileSync(join(cache, 'unsaved'), 'keep me');
    expectBlocked('dirty');
    rmSync(join(cache, 'unsaved'));
    // A stale local lock makes the refresh fail even though HEAD is readable.
    writeFileSync(join(cache, '.git/index.lock'), '');
    expectBlocked('Retry the update');
    rmSync(join(cache, '.git/index.lock'));
    run(cache, 'git', 'config', 'branch.main.merge', 'refs/heads/unrelated');
    run(project, process.execPath, cli, 'plugin', 'update', 'owner/demo');
    expect(list()).toMatchObject({ revision: next, version: '1.1.0' });
    expect(existsSync(join(project, '.codex/skills/review/SKILL.md'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
