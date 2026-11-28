import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createTestHarness } from 'wrangler';

const fixture = (name) => readFile(new URL(name, import.meta.url));

test('image reads are rejected once the per-client limit is spent', async (t) => {
  const server = createTestHarness({ workers: [{ configPath: 'wrangler.jsonc' }] });
  t.after(() => server.close());
  await server.listen();
  const worker = server.getWorker();
  const { IMAGES } = await worker.getEnv();
  await IMAGES.put('abcdefghijk.png', await fixture('./fixtures/plain.png'), {
    httpMetadata: { contentType: 'image/png' },
  });

  assert.equal((await worker.fetch('/abcdefghijk.png')).status, 200);

  // The limiter is approximate, so only bound where the first rejection lands.
  let limited = null;
  for (let request = 2; request <= 1500 && !limited; request++) {
    const response = await worker.fetch('/abcdefghijk.png');
    if (response.status === 429) {
      limited = {
        request,
        retryAfter: response.headers.get('retry-after'),
        body: await response.text(),
      };
    } else {
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
  }

  assert.ok(limited, 'expected a 429 before 1500 requests');
  assert.ok(limited.request > 1000, `early 429 at request ${limited.request}`);
  assert.equal(limited.retryAfter, '60');
  assert.match(limited.body, /Too many requests/);
});
