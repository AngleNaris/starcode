import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { starProgressTaskId } from '../src/context/star-delivery-plan.js';
import {
  syncStarProgressPage,
  updateStarProgressHtml,
} from '../src/context/star-progress.js';

const page =
  '<h1>Keep me</h1>\n<script type="application/json" id="starcode-progress-data">{"schemaVersion":1,"tasks":[{"taskId":"export","status":"未完成","reason":null,"label":"Export"},{"taskId":"later","status":"未完成","reason":null}]}</script>\n<script>keepApplication()</script>';
describe('optional star progress view', () => {
  it('ignores example bindings inside Markdown fences', () => {
    expect(
      starProgressTaskId(
        '```html\n<!-- starcode:progress-task example -->\n```\n<!-- starcode:progress-task actual -->',
      ),
    ).toBe('actual');
    expect(() =>
      starProgressTaskId(
        '<!-- starcode:progress-task a -->\n<!-- starcode:progress-task b -->',
      ),
    ).toThrow('ambiguous');
  });
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'starcode-progress-'));
  });
  afterEach(async () => {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  it('updates only the mapped data, escapes script terminators and preserves other tasks and HTML', () => {
    const next = updateStarProgressHtml(
      page,
      'export',
      '阻塞',
      'Need user decision: </script><script>bad()</script>',
    );
    expect(next.startsWith('<h1>Keep me</h1>\n')).toBe(true);
    expect(next.endsWith('\n<script>keepApplication()</script>')).toBe(true);
    expect(next).toContain('\\u003c/script>');
    expect(next).toContain('"taskId":"later","status":"未完成","reason":null');
    expect(next).toContain('"label":"Export"');
    expect(
      updateStarProgressHtml(
        next,
        'export',
        '阻塞',
        'Need user decision: </script><script>bad()</script>',
      ),
    ).toBe(next);
  });
  it('never guesses a missing, duplicate, malformed or unmapped contract', () => {
    for (const html of [
      '<p>unstructured</p>',
      page + page,
      page.replace('"schemaVersion":1', '"schemaVersion":2'),
      page.replace('"tasks":', '"tasks":broken'),
      page.replace('"taskId":"later"', '"taskId":"export"'),
    ]) {
      expect(() =>
        updateStarProgressHtml(html, 'export', '进行中', null),
      ).toThrow();
    }
    expect(() =>
      updateStarProgressHtml(page, 'unknown', '进行中', null),
    ).toThrow();
    expect(() =>
      updateStarProgressHtml(`<!--${page}-->`, 'export', '进行中', null),
    ).toThrow();
    expect(() =>
      updateStarProgressHtml(
        `<script>const sample = '${page}'</script>`,
        'export',
        '进行中',
        null,
      ),
    ).toThrow();
    expect(() =>
      updateStarProgressHtml(
        `${page}<div id='starcode-progress-data'></div>`,
        'export',
        '进行中',
        null,
      ),
    ).toThrow();
  });
  it('degrades absent, invalid or out-of-scope pages without creating or changing them', async () => {
    expect(
      await syncStarProgressPage(root, 'export', '进行中', null, true),
    ).toEqual({ status: 'absent' });
    const file = path.join(root, '项目进度.html');
    await writeFile(file, page);
    expect(
      await syncStarProgressPage(root, 'export', '进行中', null, false),
    ).toMatchObject({ status: 'manual_sync' });
    expect(await readFile(file, 'utf8')).toBe(page);
    expect(
      await syncStarProgressPage(root, 'export', '进行中', null, true),
    ).toEqual({ status: 'synced' });
    await writeFile(file, '<p>unstructured</p>');
    expect(
      await syncStarProgressPage(root, 'export', '进行中', null, true),
    ).toMatchObject({ status: 'manual_sync' });
    expect(await readFile(file, 'utf8')).toBe('<p>unstructured</p>');
  });
  it('does not follow a symlink to any other file', async () => {
    await writeFile(path.join(root, 'other.html'), page);
    await symlink(
      path.join(root, 'other.html'),
      path.join(root, '项目进度.html'),
    );
    expect(
      await syncStarProgressPage(root, 'export', '进行中', null, true),
    ).toMatchObject({ status: 'manual_sync' });
    expect(await readFile(path.join(root, 'other.html'), 'utf8')).toBe(page);
  });
});
