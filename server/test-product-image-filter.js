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

function freshModule() {
  delete require.cache[require.resolve('./src/ai/product-image-filter')];
  return require('./src/ai/product-image-filter');
}

test('no GEMINI_API_KEY -> indices=[], status=no-api-key, không gọi fetch', async () => {
  delete process.env.GEMINI_API_KEY;
  let called = false;
  await withMockedGlobals({ fetch: async () => { called = true; return fakeImageResponse(); } }, async () => {
    const { findIrrelevantImages } = freshModule();
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], 'Test');
    assert.deepEqual(result.indices, []);
    assert.equal(result.status, 'no-api-key');
  });
  assert.equal(called, false);
});

test('parses 1-based indices from Gemini response into 0-based, clamped to valid range', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  const { findIrrelevantImages } = freshModule();
  const urls = ['https://example.test/1.jpg', 'https://example.test/2.jpg', 'https://example.test/3.jpg'];
  await withMockedGlobals({
    fetch: async (url) => {
      if (String(url).includes('generativelanguage')) {
        return {
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: 'Trả lời: [2, 99, 2]' }] }, finishReason: 'STOP' }] }),
        };
      }
      return fakeImageResponse();
    },
  }, async () => {
    const result = await findIrrelevantImages(urls, 'Echo Show 8');
    assert.deepEqual(result.indices, [1]); // index 2 (1-based) -> 1 (0-based); 99 out of range dropped; dup removed
    assert.match(result.status, /^ok\(/);
  });
  delete process.env.GEMINI_API_KEY;
});

test('Gemini API HTTP failure fails open -> indices=[], status chứa mã lỗi', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  const { findIrrelevantImages } = freshModule();
  await withMockedGlobals({
    fetch: async (url) => {
      if (String(url).includes('generativelanguage')) return { ok: false, status: 429, text: async () => 'rate limited' };
      return fakeImageResponse();
    },
  }, async () => {
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], '');
    assert.deepEqual(result.indices, []);
    assert.equal(result.status, 'http-429');
  });
  delete process.env.GEMINI_API_KEY;
});

test('response bị cắt cụt trước khi đóng mảng JSON -> fails open, status báo rõ finishReason', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  const { findIrrelevantImages } = freshModule();
  await withMockedGlobals({
    fetch: async (url) => {
      if (String(url).includes('generativelanguage')) {
        return {
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: 'Đây là danh sách ảnh cần loại: [1, 2' }] }, finishReason: 'MAX_TOKENS' }] }),
        };
      }
      return fakeImageResponse();
    },
  }, async () => {
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], '');
    assert.deepEqual(result.indices, []);
    assert.match(result.status, /no-json-array/);
    assert.match(result.status, /MAX_TOKENS/);
  });
  delete process.env.GEMINI_API_KEY;
});

test('a thrown/aborted call fails open -> indices=[], status chứa thông tin lỗi', async () => {
  process.env.GEMINI_API_KEY = 'fake-key';
  const { findIrrelevantImages } = freshModule();
  await withMockedGlobals({ fetch: async () => { throw new Error('network down'); } }, async () => {
    const result = await findIrrelevantImages(['https://example.test/a.jpg'], '');
    assert.deepEqual(result.indices, []);
    assert.match(result.status, /^error:/);
  });
  delete process.env.GEMINI_API_KEY;
});
