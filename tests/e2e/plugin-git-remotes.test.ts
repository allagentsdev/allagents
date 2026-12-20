import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as load } from 'yaml';

const repoRoot = join(import.meta.dir, '../..');
const cli = join(repoRoot, 'dist/index.js');
const decoder = new TextDecoder();
let root: string;
let project: string;
let home: string;
let upstream: string;
let remote: string;
let gitConfig: string;

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', PATH: `/usr/bin:${process.env.PATH ?? ''}` },
    stdout: 'pipe', stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw new Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

function run(args: string[], extra: Record<string, string> = {}) {
  const result = Bun.spawnSync([cli, '--json', ...args], {
    cwd: project,
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home, ALLAGENTS_TEST_HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1',
      PATH: `/usr/bin:${process.env.PATH ?? ''}`,
      GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', ...extra,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  return { exit: result.exitCode, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
}

function content(version: string) {
  return `---\nname: fixture\ndescription: Git remote fixture\n---\n${version}\n`;
}

function artifact(client: string) {
  return join(project, `.${client}`, 'skills', 'fixture', 'SKILL.md');
}

function sources() {
  return JSON.parse(readFileSync(join(project, '.allagents', 'sync-state.json'), 'utf8')).sources;
}

beforeAll(() => {
  const result = Bun.spawnSync(['bun', 'run', 'build'], { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe' });
  if (result.exitCode !== 0) throw new Error(decoder.decode(result.stderr));
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'allagents-git-remote-'));
  project = join(root, 'project'); home = join(root, 'home');
  upstream = join(root, 'upstream'); remote = join(root, 'remote.git');
  gitConfig = join(root, 'gitconfig');
  for (const path of [project, home, upstream, join(project, '.allagents')]) mkdirSync(path, { recursive: true });
  writeFileSync(gitConfig, '');
  git(upstream, 'init', '--initial-branch=main');
  git(upstream, 'config', '--local', 'user.name', 'Git fixture');
  git(upstream, 'config', '--local', 'user.email', 'fixture@example.invalid');
  for (const name of ['fixture', 'unselected']) {
    const path = join(upstream, 'collection', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'SKILL.md'), name === 'fixture' ? content('one') : '---\nname: unselected\ndescription: unselected\n---\n');
  }
  git(upstream, 'add', 'collection'); git(upstream, 'commit', '-m', 'initial fixture');
  git(upstream, 'tag', 'v1');
  git(root, 'clone', '--bare', upstream, remote);
  writeFileSync(gitConfig, `[url "file://${remote}"]\n\tinsteadOf = ssh://git@git.example.invalid:2222/team/skills.git\n\tinsteadOf = git@git.example.invalid:team/skills.git\n\tinsteadOf = https://git.example.invalid/team/skills.git\n`);
  writeFileSync(join(project, '.allagents', 'workspace.yaml'), 'version: 2\nrepositories: []\nclients: [codex, pi]\nplugins: []\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('file-mode Git remotes through the built CLI', () => {
  test.each(['project', 'user'] as const)('extends the canonical marketplace allowlist when reinstalling its repository alias at %s scope', (scope) => {
    for (const name of ['fixture', 'unselected']) {
      const directory = join(upstream, 'plugins', 'bundle', 'skills', name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n`);
    }
    mkdirSync(join(upstream, '.claude-plugin'), { recursive: true });
    writeFileSync(join(upstream, '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'canonical-market',
      plugins: [{ name: 'bundle', source: './plugins/bundle' }],
    }));
    git(upstream, 'add', '.claude-plugin', 'plugins');
    git(upstream, 'commit', '-m', 'add marketplace fixture');
    git(upstream, 'push', remote, 'main');
    writeFileSync(gitConfig, readFileSync(gitConfig, 'utf8') + `[url "file://${remote}"]\n\tinsteadOf = https://github.com/fixture/selection-market.git\n`);
    const source = 'bundle@fixture/selection-market';
    const install = (skill: string) => run(['plugin', 'install', source, '--scope', scope, '--client', 'codex', '--skill', skill, '--yes']);
    const first = install('fixture');
    expect(first.exit, first.stdout + first.stderr).toBe(0);
    const destination = scope === 'user' ? home : project;
    const configPath = join(destination, '.allagents', 'workspace.yaml');
    writeFileSync(configPath, 'version: 2\nrepositories: []\nclients: [codex]\nplugins:\n  - source: bundle@canonical-market\n    skills: [fixture]\n    exclude: [private/**]\n    hooks: false\n');

    const second = install('unselected');

    expect(second.exit, second.stdout + second.stderr).toBe(0);
    const config = load(readFileSync(configPath, 'utf8')) as { plugins: unknown[] };
    expect(config.plugins).toEqual([{
      source: 'bundle@canonical-market',
      skills: ['fixture', 'unselected'],
      exclude: ['private/**'],
      hooks: false,
    }]);
    for (const skill of ['fixture', 'unselected']) {
      expect(existsSync(join(destination, '.codex', 'skills', skill, 'SKILL.md'))).toBe(true);
    }
  }, 30_000);

  test('local plugin installation checks an unchanged remote once and still applies later upstream changes', () => {
    const source = 'https://github.com/fixture/refresh/tree/main/collection/fixture';
    writeFileSync(gitConfig, readFileSync(gitConfig, 'utf8') + `[url "file://${remote}"]\n\tinsteadOf = https://github.com/fixture/refresh.git\n`);
    writeFileSync(join(project, '.allagents', 'workspace.yaml'), `version: 2\nrepositories: []\nclients: [codex, pi]\nplugins:\n  - source: '${source}'\n    install: file\n`);
    const local = join(project, 'local', 'skills', 'local');
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, 'SKILL.md'), '---\nname: local\ndescription: Local fixture\n---\n');
    const args = ['plugin', 'install', './local', '--scope', 'project', '--client', 'codex,pi', '--yes'];
    expect(run(args).exit).toBe(0);
    const trace = join(root, 'trace.jsonl');
    const repeat = run(args, { GIT_TRACE2_EVENT: trace });
    expect(repeat.exit, repeat.stdout + repeat.stderr).toBe(0);
    expect(repeat.stderr).toBe('');
    expect(JSON.parse(repeat.stdout).success).toBe(true);
    const commands = readFileSync(trace, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((event) => event.event === 'cmd_name')
      .map((event) => event.name);
    expect(commands.filter((name) => name === 'ls-remote')).toHaveLength(1);
    expect(commands).not.toContain('pull');
    expect(commands).not.toContain('fetch');
    for (const client of ['codex', 'pi']) expect(readFileSync(artifact(client), 'utf8')).toBe(content('one'));

    writeFileSync(join(upstream, 'collection', 'fixture', 'SKILL.md'), content('two'));
    git(upstream, 'add', 'collection'); git(upstream, 'commit', '-m', 'advance during install'); git(upstream, 'push', remote, 'main');
    expect(run(args).exit).toBe(0);
    for (const client of ['codex', 'pi']) expect(readFileSync(artifact(client), 'utf8')).toBe(content('two'));
    rmSync(remote, { recursive: true, force: true });
    expect(run(args).exit).toBe(0);
    for (const client of ['codex', 'pi']) expect(readFileSync(artifact(client), 'utf8')).toBe(content('two'));
  }, 30_000);

  for (const transport of [
    'ssh://git@git.example.invalid:2222/team/skills.git',
    'git@git.example.invalid:team/skills.git',
    'https://git.example.invalid/team/skills.git',
  ]) {
    test(`installs, refreshes and removes selected skills from ${transport}`, () => {
      const source = `${transport}#subdir=collection&ref=main`;
      const installed = run(['plugin', 'install', source, '--scope', 'project', '--client', 'codex,pi', '--skill', 'fixture', '--yes']);
      expect(installed.stdout).not.toContain('Plugin not found at');
      expect(installed.exit, installed.stdout + installed.stderr).toBe(0);
      for (const client of ['codex', 'pi']) {
        expect(readFileSync(artifact(client), 'utf8')).toBe(content('one'));
        expect(existsSync(join(project, `.${client}`, 'skills', 'unselected'))).toBe(false);
      }
      const initialSha = git(upstream, 'rev-parse', 'HEAD');
      expect(Object.values(sources())).toContainEqual(expect.objectContaining({ resolvedSha: initialSha, requestedRef: 'main' }));

      const ownedByUser = join(project, '.codex', 'skills', 'user-owned', 'SKILL.md');
      mkdirSync(join(project, '.codex', 'skills', 'user-owned'), { recursive: true });
      writeFileSync(ownedByUser, 'user-owned\n');
      writeFileSync(join(upstream, 'collection', 'fixture', 'SKILL.md'), content('two'));
      git(upstream, 'add', 'collection'); git(upstream, 'commit', '-m', 'advance fixture');
      git(upstream, 'push', remote, 'main');
      const updated = run(['plugin', 'update', '--scope', 'project']);
      expect(updated.exit).toBe(0);
      for (const client of ['codex', 'pi']) expect(readFileSync(artifact(client), 'utf8')).toBe(content('two'));
      expect(Object.values(sources())).toContainEqual(expect.objectContaining({ resolvedSha: git(upstream, 'rev-parse', 'HEAD') }));
      expect(run(['plugin', 'update', '--scope', 'project']).exit).toBe(0);
      const status = run(['status']);
      expect(status.exit).toBe(0);
      expect(status.stdout).toContain('"available": true');

      rmSync(remote, { recursive: true, force: true });
      const offline = run(['workspace', 'sync', '--offline']);
      expect(offline.exit).toBe(0);
      expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('two'));
      expect(run(['plugin', 'uninstall', source, '--scope', 'project']).exit).toBe(0);
      expect(existsSync(artifact('codex'))).toBe(false);
      expect(readFileSync(ownedByUser, 'utf8')).toBe('user-owned\n');
    }, 30_000);
  }

  test('uses an object ref and keeps a tagged checkout separate from default HEAD', () => {
    const source = 'ssh://git@git.example.invalid:2222/team/skills.git#subdir=collection';
    writeFileSync(join(upstream, 'collection', 'fixture', 'SKILL.md'), content('two'));
    git(upstream, 'add', 'collection'); git(upstream, 'commit', '-m', 'advance'); git(upstream, 'push', remote, 'main');
    writeFileSync(join(project, '.allagents', 'workspace.yaml'), `version: 2\nrepositories: []\nclients: [codex, pi]\nplugins:\n  - source: '${source}'\n    install: file\n    ref: v1\n    skills: [fixture]\n`);
    const synced = run(['workspace', 'sync']);
    expect(synced.exit).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('one'));
    expect(run(['plugin', 'update', '--scope', 'project']).exit).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('one'));
    expect(Object.values(sources())).toContainEqual(expect.objectContaining({ requestedRef: 'v1', resolvedSha: git(upstream, 'rev-parse', 'v1') }));
    writeFileSync(join(project, '.allagents', 'workspace.yaml'), `version: 2\nrepositories: []\nclients: [codex, pi]\nplugins:\n  - source: '${source}'\n    install: file\n    ref: v1\n    skills: [fixture]\n  - source: '${source}'\n    install: file\n    skills: [unselected]\n`);
    expect(run(['workspace', 'sync']).exit).toBe(0);
    const cacheRoot = join(home, '.allagents', 'plugins', 'marketplaces');
    expect(readdirSync(cacheRoot).filter((name) => name.startsWith('git-')).length).toBe(2);
    expect(Object.keys(sources()).length).toBe(2);
    expect(Object.values(sources())).toContainEqual(expect.objectContaining({ resolvedSha: git(upstream, 'rev-parse', 'main') }));
  }, 30_000);

  test('lists the file selection once beside a native declaration sharing its cache', () => {
    const source = 'git@git.example.invalid:team/skills.git#subdir=collection&ref=main';
    const installed = run(['plugin', 'install', source, '--scope', 'project', '--client', 'codex', '--skill', 'fixture', '--yes']);
    expect(installed.exit, installed.stdout + installed.stderr).toBe(0);
    writeFileSync(join(project, '.allagents', 'workspace.yaml'), `version: 2\nrepositories: []\nclients: [codex, pi]\nplugins:\n  - source: '${source}'\n    install: file\n    clients: [codex]\n    skills: [fixture]\n  - source: '${source}'\n    install: native\n    clients: [pi]\n`);
    const listed = run(['skill', 'list', '--scope', 'project']);
    expect(listed.exit, listed.stdout + listed.stderr).toBe(0);
    const skills = JSON.parse(listed.stdout).data.skills;
    expect(skills).toHaveLength(2);
    expect(skills.filter((skill: { disabled: boolean }) => !skill.disabled).map((skill: { name: string }) => skill.name)).toEqual(['fixture']);
  }, 30_000);

  test('refreshes a direct GitHub HTTPS declaration with an object ref', () => {
    const source = 'https://github.com/fixture/skills';
    writeFileSync(gitConfig, readFileSync(gitConfig, 'utf8') + `[url "file://${remote}"]\n\tinsteadOf = ${source}.git\n`);
    writeFileSync(join(project, '.allagents', 'workspace.yaml'), `version: 2\nrepositories: []\nclients: [codex]\nplugins:\n  - source: '${source}'\n    ref: main\n    install: file\n    skills: [fixture]\n`);
    const synced = run(['workspace', 'sync']);
    expect(synced.exit, synced.stdout + synced.stderr).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('one'));
    writeFileSync(join(upstream, 'collection', 'fixture', 'SKILL.md'), content('two'));
    git(upstream, 'add', 'collection'); git(upstream, 'commit', '-m', 'advance HTTPS fixture'); git(upstream, 'push', remote, 'main');
    const updated = run(['plugin', 'update', '--scope', 'project']);
    expect(updated.exit, updated.stdout + updated.stderr).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('two'));
    expect(Object.values(sources())).toContainEqual(expect.objectContaining({ requestedRef: 'main', resolvedSha: git(upstream, 'rev-parse', 'main') }));
  }, 30_000);

  test('fails offline without a cache and reports remote transport failures', () => {
    const source = 'ssh://git@git.example.invalid:2222/team/skills.git';
    writeFileSync(join(project, '.allagents', 'workspace.yaml'), `version: 2\nrepositories: []\nclients: [codex]\nplugins:\n  - source: '${source}'\n    install: file\n`);
    const offline = run(['workspace', 'sync', '--offline']);
    expect(offline.exit).toBe(1);
    expect(offline.stdout.toLowerCase()).toContain('offline');
    rmSync(remote, { recursive: true, force: true });
    const failed = run(['plugin', 'install', source, '--scope', 'user', '--client', 'codex', '--yes']);
    expect(failed.exit).toBe(1);
    expect(failed.stdout).not.toContain('Plugin not found at');
    expect(failed.stdout.toLowerCase()).toMatch(/git|repository|fetch|clone/);
  }, 30_000);
});


describe('credential rejection through the built CLI', () => {
  for (const source of [
    'https://fake-token@git.example.invalid/team/skills.git',
    'https:///fake-token@git.example.invalid/team/skills.git',
    'git:https://fake-token@git.example.invalid/team/skills.git',
    'https://fake-user:fake-password@github.com/team/skills.git',
    'ssh://git:fake-password@git.example.invalid:2222/team/skills.git',
    'ssh:/git:fake-password@git.example.invalid/team/skills.git',
  ]) {
    test('rejects credentials before project/user writes or terminal output', () => {
      const config = join(project, '.allagents', 'workspace.yaml');
      const original = readFileSync(config, 'utf8');
      for (const scope of ['project', 'user']) {
        const result = run(['plugin', 'install', source, '--scope', scope, '--client', 'codex', '--yes']);
        expect(result.exit).toBe(1);
        expect(JSON.parse(result.stdout).error).toContain('credential');
        expect(result.stdout + result.stderr).not.toContain('fake');
        expect(readFileSync(config, 'utf8')).toBe(original);
        expect(existsSync(join(home, '.allagents'))).toBe(false);
      }
      writeFileSync(config, `version: 2\nrepositories: []\nclients: [codex]\nplugins:\n  - source: '${source}'\n    install: file\n`);
      for (const args of [['workspace', 'sync'], ['plugin', 'update', '--scope', 'project'], ['status'], ['plugin', 'list']]) {
        const result = run(args);
        expect(result.exit).toBe(1);
        expect(result.stdout + result.stderr).not.toContain('fake');
      }
      expect(existsSync(join(project, '.allagents', 'sync-state.json'))).toBe(false);
    });
  }
});


test('skill add rejects a padded credential source before human output', () => {
  const config = join(project, '.allagents', 'workspace.yaml');
  const original = readFileSync(config, 'utf8');
  for (const source of [' https://fake-token@git.example.invalid/team/skills.git', 'git: https://fake-token@git.example.invalid/team/skills.git', 'ssh:/git:fake-password@git.example.invalid/team/skills.git']) {
    for (const args of [['skill', 'add', 'fixture', '--from', source], ['skill', 'add', source, '--all']]) {
      const result = Bun.spawnSync([cli, ...args, '--scope', 'project', '--client', 'codex', '--yes'], {
        cwd: project,
        env: { ...process.env, ALLAGENTS_TEST_HOME: home, HOME: home, USERPROFILE: home, NO_COLOR: '1', ALLAGENTS_SKIP_UPDATE_CHECK: '1' },
        stdout: 'pipe', stderr: 'pipe',
      });
      const output = decoder.decode(result.stdout) + decoder.decode(result.stderr);
      expect(result.exitCode).toBe(1);
      expect(output).toContain('credential');
      expect(output).not.toContain('fake');
      expect(readFileSync(config, 'utf8')).toBe(original);
      expect(existsSync(join(project, '.allagents', 'sync-state.json'))).toBe(false);
    }
  }
});

describe('project workspace.lock', () => {
  const source = 'https://git.example.invalid/team/skills.git';
  const lockPath = () => join(project, '.allagents', 'workspace.lock');
  const config = () => join(project, '.allagents', 'workspace.yaml');
  const frozen = () => run(['update', '--frozen-lockfile']);
  const refresh = () => run(['update', '--write-lockfile']);

  beforeEach(() => {
    writeFileSync(config(), `version: 2
repositories: []
clients: [codex]
plugins:
  - source: '${source}#subdir=collection/fixture'
    ref: v1
    install: file
  - source: '${source}#ref=main&subdir=collection/unselected'
    install: file
`);
  });

  test('restores a moved tag on a clean machine, then explicitly refreshes it', () => {
    const first = git(upstream, 'rev-parse', 'HEAD');
    const initial = refresh();
    expect(initial.exit, initial.stdout + initial.stderr).toBe(0);
    const original = readFileSync(lockPath(), 'utf8');
    expect(JSON.parse(original).plugins.map((p: { commit: string }) => p.commit)).toEqual([first, first]);
    writeFileSync(join(upstream, 'collection/fixture/SKILL.md'), content('two'));
    git(upstream, 'commit', '-am', 'advance');
    git(upstream, 'tag', '-f', 'v1');
    git(upstream, 'push', '--force', remote, 'main', 'v1');
    rmSync(home, { recursive: true });
    mkdirSync(home);
    rmSync(join(project, '.codex'), { recursive: true });
    rmSync(join(project, '.allagents/sync-state.json'));
    const restored = frozen();
    expect(restored.exit, restored.stdout + restored.stderr).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('one'));
    expect(existsSync(join(project, '.codex/skills/unselected/SKILL.md'))).toBe(true);
    expect(readFileSync(lockPath(), 'utf8')).toBe(original);
    const skillUpdate = run(['skill', 'update', '--scope', 'project', '--yes']);
    expect(skillUpdate.exit).toBe(1);
    expect(skillUpdate.stdout).toContain('update --write-lockfile');
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('one'));
    expect(run(['update', '--frozen-lockfile', '--offline']).exit).toBe(0);
    expect(run(['update', '--scope', 'project']).exit).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('two'));
    expect(readFileSync(lockPath(), 'utf8')).toBe(original);
    expect(frozen().exit).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('one'));
    expect(refresh().exit).toBe(0);
    expect(readFileSync(artifact('codex'), 'utf8')).toBe(content('two'));
    expect(readFileSync(lockPath(), 'utf8')).not.toBe(original);
  }, 45000);

  test('keeps distinct commits for the same GitHub plugin at two refs', () => {
    writeFileSync(gitConfig, `[url "file://${remote}"]\n  insteadOf = https://github.com/example/bundle.git\n`);
    writeFileSync(join(upstream, 'collection/fixture/SKILL.md'), content('two'));
    git(upstream, 'commit', '-am', 'advance main only');
    git(upstream, 'push', remote, 'main');
    writeFileSync(config(), `version: 2
repositories: []
clients: [codex, pi]
plugins:
  - source: example/bundle@v1/collection/fixture
    clients: [codex]
    install: file
  - source: example/bundle@main/collection/fixture
    clients: [pi]
    install: file
`);
    const initial = refresh();
    expect(initial.exit, initial.stdout + initial.stderr).toBe(0);
    expect(JSON.parse(readFileSync(lockPath(), 'utf8')).plugins).toEqual([
      { source: 'example/bundle@main/collection/fixture', commit: git(upstream, 'rev-parse', 'main') },
      { source: 'example/bundle@v1/collection/fixture', commit: git(upstream, 'rev-parse', 'v1') },
    ]);
    expect(frozen().exit).toBe(0);
    for (const [client, version] of [['codex', 'one'], ['pi', 'two']] as const) {
      const skill = join(project, `.${client}`, 'skills', 'example_fixture_fixture', 'SKILL.md');
      expect(readFileSync(skill, 'utf8').trim().endsWith(version)).toBe(true);
    }
  }, 30000);

  test('rejects a local plugin without publishing a partial lock', () => {
    writeFileSync(config(), readFileSync(config(), 'utf8') + '  - ./local\n');
    const result = refresh();
    expect(result.exit).toBe(1);
    expect(result.stdout).toContain('direct Git file plugins');
    expect(existsSync(lockPath())).toBe(false);
    expect(existsSync(artifact('codex'))).toBe(false);
  }, 10000);

  test('missing, stale, malformed and unreachable pins fail before project or user writes', () => {
    expect(frozen().exit).toBe(1);
    expect(existsSync(join(home, '.allagents/workspace.yaml'))).toBe(false);
    expect(existsSync(join(project, '.allagents/sync-state.json'))).toBe(false);
    expect(refresh().exit).toBe(0);
    const state = join(project, '.allagents/sync-state.json');
    const before = readFileSync(state, 'utf8');
    const { plugins } = JSON.parse(readFileSync(lockPath(), 'utf8'));
    writeFileSync(artifact('codex'), 'user changes');
    writeFileSync(join(project, 'skills-lock.json'), 'untouched');
    for (const entries of [
      plugins.slice(1), [...plugins, plugins[0]],
      [plugins[0], { ...plugins[1], commit: 'main' }],
      [plugins[0], { ...plugins[1], commit: 'a'.repeat(40) }],
    ]) {
      const bytes = JSON.stringify({ version: 1, plugins: entries });
      writeFileSync(lockPath(), bytes);
      const result = frozen();
      expect(result.exit, result.stdout).toBe(1);
      expect(JSON.parse(result.stdout).success).toBe(false);
      expect(readFileSync(state, 'utf8')).toBe(before);
      expect(readFileSync(lockPath(), 'utf8')).toBe(bytes);
      expect(readFileSync(artifact('codex'), 'utf8')).toBe('user changes');
      expect(readFileSync(join(project, 'skills-lock.json'), 'utf8')).toBe('untouched');
    }
  }, 45000);
});
