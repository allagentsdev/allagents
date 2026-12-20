import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

const excludedDirectories = new Set(['.git', '__pycache__', '__pypackages__']);

/** Match vercel-labs/skills src/skills/hash.ts for installed project v2 skills. */
export async function localSkillModification(
  root: string,
  expected: unknown,
  scope: unknown,
): Promise<boolean | undefined> {
  if (
    typeof expected !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(expected) ||
    (scope !== undefined && scope !== 'skill-file')
  )
    return;

  const files: { path: Buffer; target: string }[] = [];
  const ancestors = new Set<string>();
  async function visit(dir: string, prefix: string) {
    if (ancestors.has(dir)) return;
    ancestors.add(dir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (scope === 'skill-file' && entry.name !== 'SKILL.md') continue;
      if (entry.name === 'metadata.json') continue;
      const path = prefix + entry.name;
      let target = join(dir, entry.name);
      let info: Pick<typeof entry, 'isDirectory' | 'isFile'> = entry;
      if (entry.isSymbolicLink()) {
        try {
          target = await realpath(target);
        } catch (error) {
          if (
            ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(
              (error as NodeJS.ErrnoException).code ?? '',
            )
          )
            continue;
          throw error;
        }
        if (
          !target.startsWith(root + sep) ||
          relative(root, target)
            .split(sep)
            .some((part) => part.toLowerCase() === '.git')
        )
          continue;
        info = await stat(target);
      }
      if (info.isDirectory() && !excludedDirectories.has(entry.name)) {
        await visit(target, `${path}/`);
      } else if (info.isFile()) {
        files.push({ path: Buffer.from(path.replaceAll('\\', '/')), target });
      }
    }
    ancestors.delete(dir);
  }

  try {
    await visit(root, '');
    if (!files.some((file) => file.path.toString() === 'SKILL.md')) return;
    files.sort((a, b) => Buffer.compare(a.path, b.path));
    const hash = createHash('sha256');
    for (const { path, target } of files) {
      let bytes = await readFile(target);
      if (!bytes.includes(0) && bytes.includes('\r\n')) {
        bytes = Buffer.from(
          bytes.toString('latin1').replaceAll('\r\n', '\n'),
          'latin1',
        );
      }
      hash
        .update(path)
        .update('\0')
        .update(String(bytes.length))
        .update('\0')
        .update(bytes);
    }
    return hash.digest('hex') !== expected.toLowerCase();
  } catch {
    // An unreadable installation provides no evidence of a local edit.
    return undefined;
  }
}
