import { gitFixtureEnv } from '../../helpers/env.js';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolvePluginRevision } from '../../../src/core/plugin-revision.js';
import { PORTABLE_PLUGIN_SCHEMA } from '../../../src/core/portable-plugin.js';
import { getPluginCachePath } from '../../../src/utils/plugin-path.js';

let project: string;
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'allagents-plugin-revision-'));
  home = join(project, 'home');
  previousHome = process.env.ALLAGENTS_TEST_HOME;
  process.env.ALLAGENTS_TEST_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.ALLAGENTS_TEST_HOME;
  else process.env.ALLAGENTS_TEST_HOME = previousHome;
  rmSync(project, { recursive: true, force: true });
});

function json(path: string, body: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(body));
}

function commit(cwd: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitFixtureEnv() }).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  return git('rev-parse', 'HEAD');
}

// Other marketplace suites mock simple-git process-wide. Isolate real HEAD reads.
function inspectCheckout(source: string) {
  const path = join(import.meta.dir, '../../../src/core/plugin-revision.ts');
  const result = Bun.spawnSync([process.execPath, '-e', `
    import { resolvePluginRevision } from ${JSON.stringify(path)};
    console.log(JSON.stringify(await resolvePluginRevision(${JSON.stringify(source)}, process.cwd(), 'project')));
  `], {
    cwd: project,
    env: gitFixtureEnv(),
    stdout: 'pipe', stderr: 'pipe',
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString());
}

test('uses the selected local manifest and does not report a parent repository revision', async () => {
  const root = join(project, 'local');
  json(join(root, 'plugin.json'), { $schema: PORTABLE_PLUGIN_SCHEMA, name: 'sample', version: 'portable' });
  json(join(root, '.claude-plugin/plugin.json'), { version: 'native' });
  commit(project);
  const local = await resolvePluginRevision('./local', project, 'project');
  expect(local).toMatchObject({ root, version: 'native' });
  expect(local.revision).toBeUndefined();
  expect((await resolvePluginRevision('./local', project, 'project', {skillOnly: true})).version).toBeUndefined();
  rmSync(join(root, '.claude-plugin'), {recursive: true});
  expect(await resolvePluginRevision('./local', project, 'project')).toMatchObject({ root, version: 'portable' });
});

test('reads the selected subdirectory and revision of the ref-specific Git cache only', async () => {
  const cache = getPluginCachePath('acme', 'bundle', 'stable');
  const root = join(cache, 'extensions', 'demo');
  json(join(cache, 'plugin.json'), { version: 'repository' });
  json(join(root, 'plugin.json'), { version: '2.3' });
  const revision = commit(cache);
  expect(inspectCheckout('acme/bundle@stable/extensions/demo'))
    .toMatchObject({ root, version: '2.3', revision });
  expect(await resolvePluginRevision('acme/bundle@other/extensions/demo', project, 'user')).toEqual({});
  expect(existsSync(getPluginCachePath('acme', 'bundle', 'other'))).toBe(false);
});

test('keeps marketplace and forwarded checkout identities separate and honors registration scope', async () => {
  const market = join(home, '.allagents/plugins/marketplaces/catalog');
  const external = getPluginCachePath('org', 'code', 'release');
  const root = join(external, 'tools');
  json(join(root, 'plugin.json'), { version: '1.2.0' });
  const externalRevision = commit(external);
  json(join(market, '.claude-plugin/marketplace.json'), {
    name: 'catalog',
    plugins: [
      { name: 'inside', source: './nested', description: 'inside', version: '1.0' },
      { name: 'outside', source: {source:'github', repo:'org/code', ref:'release', path:'tools'}, description: 'external', version: 'stale' },
    ],
  });
  json(join(market, 'nested/plugin.json'), { name: 'inside' });
  const marketRevision = commit(market);
  json(join(project, '.allagents/marketplaces.json'), {
    version: 1, marketplaces: {
      catalog: { name: 'catalog', path: market, source: {type:'github', location:'org/marketplace'} },
    },
  });
  expect(inspectCheckout('inside@catalog')).toMatchObject({
    root: join(market, 'nested'), revision: marketRevision, version: '1.0', marketplaceEntry: {name:'inside'},
  });
  expect(inspectCheckout('outside@org/marketplace')).toMatchObject({
    root, revision: externalRevision, version: '1.2.0', marketplaceEntry: {name:'outside'},
  });
  expect(await resolvePluginRevision('inside@catalog', project, 'user')).toEqual({});
  expect(existsSync(join(home, '.allagents/marketplaces.json'))).toBe(false);
});

test('unreadable or unsafe metadata does not expose untrusted versions', async () => {
  const root = join(home, 'local');
  const path = join(root, 'plugin.json');
  json(path, {version: 'bad\x1b[2J'});
  expect((await resolvePluginRevision('./local', project, 'user')).version).toBeUndefined();
  rmSync(path);
  json(join(home,'outside.json'), {version:'hidden'});
  symlinkSync('../outside.json', path);
  expect((await resolvePluginRevision('./local', project, 'user')).version).toBeUndefined();
});

test('does not traverse a broad root or a remote subdirectory escaping the checkout', async () => {
  const cache = getPluginCachePath('acme', 'repo');
  json(join(project, 'external/plugin.json'), {version: 'hidden'});
  mkdirSync(cache, {recursive: true});
  symlinkSync(join(project, 'external'), join(cache, 'plugin'), 'dir');
  symlinkSync(home, join(project, 'broad'), 'dir');
  expect(await resolvePluginRevision('acme/repo/plugin', project, 'project')).toEqual({});
  expect(await resolvePluginRevision('./broad', project, 'project')).toEqual({});
});
