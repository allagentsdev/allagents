import { expect, test } from 'bun:test';
import { join } from 'node:path';

// Keep the scripted terminal prompts out of other TUI tests.
test('untracked skill navigation in an isolated project', () => {
  const result = Bun.spawnSync([
    process.execPath, 'test', join(import.meta.dir, 'tui-untracked-skills.worker.ts'),
  ]);
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
}, 30_000);
