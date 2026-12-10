import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';

it('rejects retired branding in every repository file and path', async () => {
  const forbidden = new RegExp(['man', '(?:\\s*)', 'code'].join(''), 'i');
  const violations: string[] = [];
  async function visit(dir: string) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (['.git', 'node_modules'].includes(e.name) || e.isSymbolicLink())
        continue;
      const file = path.join(dir, e.name);
      if (forbidden.test(e.name)) violations.push(file);
      if (e.isDirectory()) await visit(file);
      else if (
        e.isFile() &&
        forbidden.test((await readFile(file)).toString('utf8'))
      )
        violations.push(file);
    }
  }
  await visit(process.cwd());
  expect(violations).toEqual([]);
}, 30000);
