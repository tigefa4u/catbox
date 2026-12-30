import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestHarness } from 'wrangler';

test('the full-screen viewer renders for valid image keys', async (t) => {
  const server = createTestHarness({ workers: [{ configPath: 'wrangler.jsonc' }] });
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker();

  const key = 'abcdefghijk.png';
  const viewer = await worker.fetch(`/view/${key}`);
  assert.equal(viewer.status, 200);
  assert.match(viewer.headers.get('content-type') ?? '', /^text\/html/);
  assert.match(viewer.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal(viewer.headers.get('x-robots-tag'), 'noindex');
  const html = await viewer.text();
  assert.match(html, /<img[^>]+id="cb-viewer-image"[^>]+src="\/abcdefghijk\.png"/);
  assert.match(html, /\/js\/viewer\.js/);
  assert.match(html, /\/css\/viewer\.css/);

  // `?view` turns an existing raw image URL into the same viewer page.
  const shortcut = await worker.fetch(`/${key}?view`);
  assert.equal(shortcut.status, 200);
  assert.match(shortcut.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(await shortcut.text(), html);

  // Retry-token and legacy dotless keys are valid viewer keys too.
  const retryKey = `${'a'.repeat(32)}.jpg`;
  assert.equal((await worker.fetch(`/view/${retryKey}`)).status, 200);
  assert.equal((await worker.fetch('/view/abcdefghijkpng')).status, 200);

  assert.equal((await worker.fetch('/view/not-an-image.txt')).status, 404);
  assert.equal((await worker.fetch('/not-an-image.txt?view')).status, 404);
});

test('viewer assets are served as static files', async (t) => {
  const server = createTestHarness({ workers: [{ configPath: 'wrangler.jsonc' }] });
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker();
  const { ASSETS } = await worker.getEnv();

  const css = await ASSETS.fetch('https://catbox.test/css/viewer.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') ?? '', /text\/css/);
  await css.arrayBuffer();

  const script = await ASSETS.fetch('https://catbox.test/js/viewer.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type') ?? '', /javascript/);
  await script.arrayBuffer();
});
