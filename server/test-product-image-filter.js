const assert = require('node:assert/strict');
const test = require('node:test');

function withMockedGlobals(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = global[key];
    global[key] = overrides[key];
  }
  return Promise.resolve(fn()).finally(() => {
    for (const key of Object.keys(overrides)) global[key] = saved[key];
  });
}

function fakeImageResponse(ok = true) {
  return {
    ok,
    headers: { get: () => 'image/jpeg' },
    arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  };
}

test('no GEMINI_API_KEY -> returns [] without calling fetch', async () => {
  delete process.env.GEMINI_API_KEY;
  let called = false;
  await withMockedGlobals({ fetch: async () => { called = true; return fakeImageResponse(); } }, async () => {
    const { findIrrelevantImages } = require('./src/ai/product-image-filter');
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], 'Test');
    assert.deepEqual(result, []);
  });
  assert.equal(called, false);
});

test('parses 1-based indices from Gemini response into 0-based, clamped to valid range', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  delete require.cache[require.resolve('./src/ai/product-image-filter')];
  const { findIrrelevantImages } = require('./src/ai/product-image-filter');
  const urls = ['https://example.test/1.jpg', 'https://example.test/2.jpg', 'https://example.test/3.jpg'];
  await withMockedGlobals({
    fetch: async (url) => {
      if (String(url).includes('generativelanguage')) {
        return {
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: 'Trả lời: [2, 99, 2]' }] } }] }),
        };
      }
      return fakeImageResponse();
    },
  }, async () => {
    const result = await findIrrelevantImages(urls, 'Echo Show 8');
    assert.deepEqual(result, [1]); // index 2 (1-based) -> 1 (0-based); 99 out of range dropped; dup removed
  });
  delete process.env.GEMINI_API_KEY;
});

test('Gemini API failure fails open -> returns []', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  delete require.cache[require.resolve('./src/ai/product-image-filter')];
  const { findIrrelevantImages } = require('./src/ai/product-image-filter');
  await withMockedGlobals({
    fetch: async (url) => {
      if (String(url).includes('generativelanguage')) return { ok: false };
      return fakeImageResponse();
    },
  }, async () => {
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], '');
    assert.deepEqual(result, []);
  });
  delete process.env.GEMINI_API_KEY;
});

test('a thrown/aborted call fails open -> returns []', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  delete require.cache[require.resolve('./src/ai/product-image-filter')];
  const { findIrrelevantImages } = require('./src/ai/product-image-filter');
  await withMockedGlobals({ fetch: async () => { throw new Error('network down'); } }, async () => {
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], '');
    assert.deepEqual(result, []);
  });
  delete process.env.GEMINI_API_KEY;
});
